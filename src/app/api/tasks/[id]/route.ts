'use server';

/**
 * PATCH /api/tasks/[id] — Update a single task with strict version CAS (INV-09).
 *
 * ONIT-91: the UPDATE is guarded by `version = expected` (atomic CAS).
 * When the client sends `expected_version` and it does not match the current
 * version — or when a concurrent write wins between the read and the UPDATE
 * (0 rows changed) — the route returns 409 `version_conflict` WITHOUT writing.
 * Legacy clients that omit `expected_version` are still CAS-guarded against the
 * version read in this request. There is no last-write-wins warning path.
 * Supports partial updates: column, assigned_to, reviewer_id, priority,
 * cognitive_weight, deadline, title, description, is_blocked, needs_human, tags.
 *
 * Also broadcasts a 'task_changed' event for flow metrics cache invalidation.
 *
 * Uses Telegram initData auth (server-side, service_role key) instead of Supabase Auth.
 *
 * Based on: dev_setup §7.2, §7.3, TASKS.md Stage 4 FLOW-01
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { normalizeTaskTags } from '@core/taskTags';
import {
  deleteTaskCascade,
  type CascadeClient,
} from '../../../../../lib/shared/taskCascade';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
  getTaskWritePermission,
} from '../../../../../lib/api-auth';
import { TASK_FORBIDDEN_EDIT, TASK_FORBIDDEN_DELETE } from '@/lib/taskPermissions';
import {
  subtaskOwnerRow,
  canBeSubtaskAssignee,
  SUBTASK_FORBIDDEN_ASSIGNEE,
} from '@/lib/subtasks';
import {
  isReviewBypassBlocked,
  REVIEW_BYPASS_BLOCKED,
  REVIEWER_CHANGE_FORBIDDEN,
  SELF_REVIEW_FORBIDDEN,
  INVALID_REVIEWER_MESSAGE,
} from '@/lib/reviewDecision';
import {
  mergeClientTaskMetadata,
  sanitizeClientTaskMetadata,
} from '@/lib/taskClientMetadata';
import { enrichTaskRow } from '../../../../../lib/taskEnrichment';
import { stampTaskMoveActor } from '../../../../../lib/shared/taskMoveActor';
import type { Database } from '../../../../../types/supabase';
import {
  isAllowedStoryPoint,
  isValidCognitiveWeight,
  normalizeStoryPointsConfig,
} from '@/lib/storyPoints';

type TasksRow = Database['public']['Tables']['tasks']['Row'];

const VERSION_CONFLICT_MESSAGE =
  'Версия задачи изменилась (кто-то обновил её параллельно). Обновите данные и повторите.';

// ─── PATCH /api/tasks/[id] — Update task ─────────────────────────────────────

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    // Auth: единая точка извлечения initData из КЛОНА ДО чтения тела.
    const auth = await authenticateRequest(await extractInitData(request));
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const { id: taskId } = await params;
    const body = await request.json();

    // Build update object with only allowed fields
    const allowedFields = [
      'column', 'assigned_to', 'reviewer_id', 'priority',
      'cognitive_weight', 'deadline', 'title', 'description',
      'is_blocked', 'needs_human', 'tags',
      'handoff_to', 'handoff_notes', 'clarity_score', 'complexity',
      'enrichment_strategy', 'raw_input', 'source',
    ];

    // SUB-01: `null` — это «поле снять», а `undefined` — «поле не передано».
    // Различать обязательно: в UI есть «Без исполнителя» и снятый срок, но PATCH
    // отбрасывал оба, и UI отчитывался об успехе, ничего не записав.
    //
    // Список построен по фактической nullability `tasks.Row`
    // (types/supabase.ts:2210), а не на глаз: колонки из RIGHT писать в null
    // нельзя, PATCH уронил бы их NOT NULL-ошибкой на каждом таком запросе.
    // `description` сюда НЕ входит намеренно — снятие описания владелец решил
    // оставить как есть (2026-10-01), даже при явном `null` от клиента.
    const NULLABLE_PATCH_FIELDS = new Set([
      'assigned_to', 'deadline', 'reviewer_id', 'handoff_to', 'handoff_notes',
      'clarity_score', 'complexity', 'enrichment_strategy', 'raw_input', 'source',
    ]);

    const update: Partial<TasksRow> = {};
  for (const field of allowedFields) {
    const value = body[field];
    // Не передан — поле не трогаем.
    if (value === undefined) continue;
    // Явный null в NOT NULL-колонке — отбрасываем (прежнее поведение).
    if (value === null && !NULLABLE_PATCH_FIELDS.has(field)) continue;
    if (field === 'tags') {
      update.tags = normalizeTaskTags(value);
    } else {
      update[field as keyof TasksRow] = value;
    }
  }

    // Auto-set moved_to_column_at when column changes
    if ('column' in body && update.moved_to_column_at === undefined) {
      update.moved_to_column_at = new Date().toISOString();
    }

    // B4 (ai_hint v2): явный column выводит задачу из inbox. Раньше PATCH не
    // трогал is_inbox, и задача, перемещённая из inbox, так и оставалась
    // inbox=true — триггер обогащения её не видел.
    if ('column' in body && update.column !== undefined) {
      update.is_inbox = false;
    }

    // Fetch task + version, then verify membership in the task's own workspace
    // (resource-scoped tenancy — PATCH was previously missing any tenancy check).
    const supabase = createServerClient();
    const { data: taskRow, error: taskFetchError } = await supabase
      .from('tasks')
      .select('version, workspace_id, column, reviewer_id, metadata, created_by, assigned_to, parent_task_id')
      .eq('id', taskId)
      .maybeSingle();

    if (taskFetchError) {
      return NextResponse.json({ error: taskFetchError.message }, { status: 500 });
    }

    if (!taskRow) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    if (!(await isWorkspaceMember(auth.profileId!, taskRow.workspace_id))) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    // SUB-01: права на ПОДЗАДАЧУ считаются по её РОДИТЕЛЮ (created_by/assigned_to
    // родителя), а колонка остаётся собственной — от неё зависит self-claim,
    // и «взять подзадачу в работу» решается по подзадаче, не по родителю.
    //
    // Плюс (фикс бага «исполнитель подзадачи не может её сдать»): собственный
    // исполнитель подзадачи (её assigned_to) может её править и двигать —
    // правило getSubtaskPermission; UI считает права той же функцией
    // (SubtasksSection и standalone-шторка на странице flowboard).
    // parent === null для самостоятельной задачи и при гонке с ON DELETE
    // CASCADE — тогда права считаются по самой строке, как раньше
    // (тот же запасной путь, что был у subtaskOwnerRow).
    //
    // TASK-PERM: перемещение (column) и редактирование полей — это ОДИН и тот же
    // PATCH, поэтому единая проверка canEdit закрывает оба случая.
    // Правило: owner/admin — всё; автор (created_by) — правит; исполнитель
    // (assigned_to) — правит; остальные участники доски — нет.
    // Исключение — self-claim: участник может взять задачу из backlog без
    // исполнителя себе (тогда меняется только assigned_to → его worker.id).
    const permission = await getTaskWritePermission(auth.profileId!, {
      workspace_id: taskRow.workspace_id as string,
      created_by: (taskRow.created_by as string | null) ?? null,
      assigned_to: (taskRow.assigned_to as string | null) ?? null,
      column: taskRow.column as string,
      parent: await loadSubtaskParent(
        supabase,
        (taskRow as any).parent_task_id as string | null,
      ),
    });

    if (!permission) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    const actor = await getActiveWorkerInWorkspace(auth.profileId!, taskRow.workspace_id as string);
    const isSelfClaim =
      permission.canClaim &&
      actor != null &&
      body.assigned_to === actor.id &&
      body.metadata === undefined &&
      Object.keys(update).every((k) => k === 'assigned_to' || k === 'moved_to_column_at');

    if (!permission.canEdit && !isSelfClaim) {
      return NextResponse.json(
        { error: TASK_FORBIDDEN_EDIT },
        { status: 403 },
      );
    }

    // P1-1: metadata принимается только как whitelist клиентских полей
    // (external_links); серверные ключи сохраняются из taskRow.metadata.
    if (body.metadata !== undefined) {
      const sanitized = sanitizeClientTaskMetadata(body.metadata);
      if (!sanitized.ok) {
        return NextResponse.json({ error: sanitized.error }, { status: 400 });
      }
      if (sanitized.hasChanges) {
        update.metadata = mergeClientTaskMetadata(
          taskRow.metadata,
          sanitized.metadata,
        ) as TasksRow['metadata'];
      }
    }

    // P1-1 (Q2): owner/admin меняют проверяющего свободно; остальные — только
    // назначают первого активного human-проверяющего не в колонке review и не
    // себя. Смена/снятие уже назначенного — только owner/admin.
    if (update.reviewer_id !== undefined) {
      const rawNextReviewer = update.reviewer_id;
      if (rawNextReviewer !== null && typeof rawNextReviewer !== 'string') {
        return NextResponse.json(
          { error: INVALID_REVIEWER_MESSAGE, code: 'INVALID_REVIEWER' },
          { status: 400 },
        );
      }
      const currentReviewerId = (taskRow.reviewer_id as string | null) ?? null;
      const nextReviewerId = rawNextReviewer === null ? null : rawNextReviewer;
      if (nextReviewerId !== currentReviewerId) {
        if (!actor) {
          return NextResponse.json({ error: TASK_FORBIDDEN_EDIT }, { status: 403 });
        }
        const role = actor.role as string | null | undefined;
        const isOwnerAdmin = role === 'owner' || role === 'admin';
        if (!isOwnerAdmin) {
          if (currentReviewerId !== null) {
            return NextResponse.json(
              { error: REVIEWER_CHANGE_FORBIDDEN, code: 'REVIEWER_CHANGE_FORBIDDEN' },
              { status: 403 },
            );
          }
          if (taskRow.column === 'review') {
            return NextResponse.json(
              { error: REVIEWER_CHANGE_FORBIDDEN, code: 'REVIEWER_CHANGE_FORBIDDEN' },
              { status: 403 },
            );
          }
          if (nextReviewerId !== null && nextReviewerId === actor.id) {
            return NextResponse.json(
              { error: SELF_REVIEW_FORBIDDEN, code: 'SELF_REVIEW_FORBIDDEN' },
              { status: 403 },
            );
          }
        }
        if (nextReviewerId !== null) {
          const { data: reviewer, error: reviewerError } = await supabase
            .from('workers')
            .select('id')
            .eq('id', nextReviewerId)
            .eq('workspace_id', taskRow.workspace_id)
            .eq('type', 'human')
            .eq('is_active', true)
            .maybeSingle();
          if (reviewerError) {
            return NextResponse.json({ error: 'database_error' }, { status: 500 });
          }
          if (!reviewer) {
            return NextResponse.json(
              { error: INVALID_REVIEWER_MESSAGE, code: 'INVALID_REVIEWER' },
              { status: 400 },
            );
          }
        }
      }
    }

    // SUB-01: подзадаче нельзя назначить AI-агента (v1, ADR-2026-09-30).
    // Проверка именно здесь, а не только в POST /subtasks: PATCH — общий путь
    // назначения, и без него `assigned_to: <agent>` проходил бы мимо правила.
    // Побочный эффект, ради которого гард обязателен: trg_dispatch_outbox_on_assign
    // кладёт задачу в dispatch_outbox при назначении агенту, и агент получил бы
    // подзадачу в работу в обход фильтра `.is('parent_task_id', null)` в MCP.
    if (
      'assigned_to' in update &&
      (taskRow as any).parent_task_id != null &&
      update.assigned_to != null
    ) {
      const { data: assignee } = await supabase
        .from('workers')
        .select('id, type, is_active, workspace_id')
        .eq('id', update.assigned_to as string)
        .maybeSingle();

      const assigneeOk =
        assignee &&
        assignee.workspace_id === taskRow.workspace_id &&
        canBeSubtaskAssignee({
          id: assignee.id as string,
          type: assignee.type as 'human' | 'agent',
          is_active: assignee.is_active as boolean,
        });

      if (!assigneeOk) {
        return NextResponse.json(
          { error: SUBTASK_FORBIDDEN_ASSIGNEE },
          { status: 400 },
        );
      }
    }

    // ONIT-86: если человек явно переназначает остановленную задачу
    // (dispatch_blocked=true) на активного агента (смена исполнителя), это
    // осознанный возврат в работу — снимаем метку, иначе trg_dispatch_outbox_
    // guard_blocked отбросит outbox и агент не запустится. Простое
    // редактирование без смены исполнителя метку НЕ снимает.
    const rowMeta = ((taskRow.metadata as Record<string, unknown> | null) ?? {});
    if (
      rowMeta.dispatch_blocked === true &&
      'assigned_to' in update &&
      update.assigned_to &&
      update.assigned_to !== taskRow.assigned_to
    ) {
      const { data: assignee } = await supabase
        .from('workers')
        .select('id, type, is_active, workspace_id')
        .eq('id', update.assigned_to as string)
        .maybeSingle();
      if (
        assignee &&
        assignee.type === 'agent' &&
        assignee.is_active === true &&
        assignee.workspace_id === taskRow.workspace_id
      ) {
        const baseMeta =
          update.metadata && typeof update.metadata === 'object' && !Array.isArray(update.metadata)
            ? { ...(update.metadata as Record<string, unknown>) }
            : { ...rowMeta };
        delete baseMeta.dispatch_blocked;
        update.metadata = baseMeta as unknown as TasksRow['metadata'];
      }
    }

    const { data: settingsRow } = await supabase
      .from('workspace_settings')
      .select('enable_cognitive_budget, story_points_config')
      .eq('workspace_id', taskRow.workspace_id)
      .maybeSingle();
    const evaluation = {
      cognitiveWeightEnabled: (settingsRow as any)?.enable_cognitive_budget !== false,
      storyPoints: normalizeStoryPointsConfig((settingsRow as any)?.story_points_config),
    };

    if (!evaluation.cognitiveWeightEnabled && body.cognitive_weight !== undefined) {
      return NextResponse.json({ error: 'Когнитивный вес отключён для этой доски' }, { status: 400 });
    }
    if (!evaluation.storyPoints.enabled && body.story_points !== undefined) {
      return NextResponse.json({ error: 'Story Points отключены для этой доски' }, { status: 400 });
    }

    if (evaluation.cognitiveWeightEnabled && body.cognitive_weight !== undefined && !isValidCognitiveWeight(body.cognitive_weight)) {
      return NextResponse.json({ error: 'Когнитивный вес должен быть от 0 до 3' }, { status: 400 });
    }
    if (evaluation.storyPoints.enabled && body.story_points !== undefined && !isAllowedStoryPoint(body.story_points, evaluation.storyPoints.values)) {
      return NextResponse.json({ error: 'Story point должен входить в настроенную шкалу доски' }, { status: 400 });
    }
    if (!evaluation.cognitiveWeightEnabled) delete update.cognitive_weight;
    const currentTask = taskRow;

    // ONIT-91 (INV-09): strict optimistic concurrency. `expected_version` is
    // optional for backward compatibility (old TWA bundles), but the write is
    // always guarded by the version: if omitted, compare against the version
    // read above so a concurrent change between SELECT and UPDATE still returns
    // 409 instead of overwriting another edit.
    const rawExpectedVersion = (body as { expected_version?: unknown }).expected_version;
    if (
      rawExpectedVersion !== undefined &&
      rawExpectedVersion !== null &&
      (typeof rawExpectedVersion !== 'number' ||
        !Number.isInteger(rawExpectedVersion) ||
        rawExpectedVersion < 0)
    ) {
      return NextResponse.json(
        { error: 'expected_version должен быть целым неотрицательным числом' },
        { status: 400 },
      );
    }
    const currentVersion = (currentTask as any)?.version ?? 0;
    const expectedVersion =
      typeof rawExpectedVersion === 'number' ? rawExpectedVersion : currentVersion;

    if (expectedVersion !== currentVersion) {
      return NextResponse.json(
        {
          error: VERSION_CONFLICT_MESSAGE,
          code: 'version_conflict',
          current_version: currentVersion,
        },
        { status: 409 },
      );
    }

    if (currentTask) {
      // bump_task_version (BEFORE UPDATE) выставит NEW.version = OLD.version + 1;
      // совпадающее значение здесь — для полноты payload (без двойного инкремента).
      update.version = currentVersion + 1;
    }

    // Remove undefined values
    const cleanUpdate = Object.fromEntries(
      Object.entries(update).filter(([, v]) => v !== undefined),
    ) as Partial<TasksRow>;

    // Review approval workflow (миграция 049): human free-move bypass.
    // owner/admin workspace ИЛИ создатель задачи может перевести review→done
    // без Telegram-апрува — снимаем review_pending тем же UPDATE
    // (guard-триггер пропускает UPDATE без флага). Остальным — 403.
    if (
      cleanUpdate.column === 'done' &&
      taskRow.column === 'review' &&
      !taskRow.reviewer_id &&
      ((taskRow.metadata as Record<string, unknown> | null) ?? {})
        .review_pending === true
    ) {
      // actor уже получен выше (worker текущего пользователя в workspace задачи).
      const role = actor?.role as string | null | undefined;
      const isOwnerAdmin = !!actor && (role === 'owner' || role === 'admin');
      const isCreator = !!actor && !!taskRow.created_by && taskRow.created_by === actor.id;

      if (!isOwnerAdmin && !isCreator) {
        return NextResponse.json(
          {
            error:
              'Требуется согласование задачи (кнопка «Согласовать» в Telegram-уведомлении).',
          },
          { status: 403 },
        );
      }

      const meta = {
        ...((taskRow.metadata as Record<string, unknown>) || {}),
      };
      delete meta.review_pending;
      cleanUpdate.metadata = meta as TasksRow['metadata'];
    }

    // REV-02: назначенный ревьюер — согласование обязательно, мимо него не
    // ходим. Существующий гвард выше покрывает только случай «ревьюер НЕ
    // назначен»; этот закрывает обратный, иначе исполнитель (который проходит
    // canEdit) перетаскивал бы задачу с ревьюером прямо в «Сделано», минуя
    // согласование. Пропускаем самого ревьюера и owner/admin — форс-мейдж.
    if (
      cleanUpdate.column === 'done' &&
      taskRow.column !== 'done' &&
      isReviewBypassBlocked(
        { reviewer_id: taskRow.reviewer_id as string | null },
        { workerId: actor?.id, role: actor?.role as string | null | undefined },
      )
    ) {
      return NextResponse.json({ error: REVIEW_BYPASS_BLOCKED }, { status: 403 });
    }

    // Атомарный CAS: строка обновится только если её версия всё ещё равна
    // expectedVersion. При гонке между SELECT и UPDATE фильтр не найдёт строку.
    const { data, error } = await supabase
      .from('tasks')
      .update(cleanUpdate)
      .eq('id', taskId)
      .eq('workspace_id', taskRow.workspace_id)
      .eq('version', expectedVersion)
      .select()
      .single();

    if (error) {
      // Для .single() PostgREST отвечает PGRST116, когда CAS-фильтр не нашёл
      // строку (0 rows updated): это конфликт версий, а не 500.
      if (isNoRowsUpdatedError(error)) {
        return await versionConflictResponse(supabase, taskId);
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return await versionConflictResponse(supabase, taskId);
    }

    // Смена стратегии на light/skip: старый ai_hint не должен оставаться в
    // UI/агенте (hint_null_reason='light'|'skip', hint_sources пуст).
    if (update.enrichment_strategy === 'light' || update.enrichment_strategy === 'skip') {
      const { error: hintClearError } = await supabase
        .from('task_enrichments')
        .update({
          ai_hint: null,
          hint_sources: [],
          hint_evidence_card: null,
          hint_truncated: false,
          hint_null_reason: update.enrichment_strategy,
          hint_options_count: 0,
          option_fallback: false,
        })
        .eq('task_id', taskId)
        .eq('workspace_id', taskRow.workspace_id);
      if (hintClearError) {
        console.error('[PATCH /api/tasks/:id] hint clear failed', hintClearError);
        return NextResponse.json({ error: hintClearError.message }, { status: 500 });
      }
    }

    // Актор перемещения (HIST-ACTOR): колонка изменилась — проставляем
    // moved_by в строке истории. Ключ строки — (task_id, task_version);
    // версия взята из вернувшейся строки: это версия ПОСЛЕ перемещения
    // (bump_task_version инкрементит её до срабатывания триггера истории).
    if ('column' in cleanUpdate) {
      await stampTaskMoveActor(supabase, {
        taskId,
        taskVersion: data?.version ?? null,
        actorWorkerId: actor?.id ?? null,
        source: 'PATCH /api/tasks/[id]',
      });
    }

    if (evaluation.storyPoints.enabled && body.story_points !== undefined) {
      // onConflict: task_id обязателен. PK таблицы — `id`, которого в payload
      // нет, поэтому без явного target PostgREST делает INSERT и падает на
      // UNIQUE(task_id). Раньше ручная правка Story Points завершалась 500,
      // если у задачи уже была строка обогащения (то есть почти всегда).
      const { error: enrichmentError } = await supabase
        .from('task_enrichments')
        .upsert(
          {
            task_id: taskId,
            workspace_id: taskRow.workspace_id,
            story_points: body.story_points,
            sp_estimation_type: 'abstract',
            enrichment_status: 'done',
            model_used: 'manual',
            enriched_at: new Date().toISOString(),
          },
          { onConflict: 'task_id' },
        );
      if (enrichmentError) {
        return NextResponse.json({ error: enrichmentError.message }, { status: 500 });
      }
    }

    const responseTask = await enrichTaskRow(data as TasksRow);
    if (evaluation.storyPoints.enabled && body.story_points !== undefined) {
      responseTask.story_points = body.story_points;
    }

    // Broadcast task_changed event for flow metrics cache invalidation
    try {
      await supabase
        .channel('flowboard-metrics')
        .send({
          type: 'broadcast',
          event: 'task_changed',
          payload: { workspace_id: taskRow.workspace_id },
        });
    } catch {
      // Broadcast is best-effort
    }

    return NextResponse.json({
      task: responseTask,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}

/**
 * Проверка «0 строк изменено» от PostgREST при `.single()`: для одиночного
 * ответа отсутствие строк возвращается ошибкой PGRST116 (JSON object requested,
 * multiple (or no) rows returned), а не пустым data.
 */
function isNoRowsUpdatedError(error: {
  code?: string | null;
  details?: string | null;
  message?: string | null;
}): boolean {
  return (
    error.code === 'PGRST116' ||
    /0 rows/i.test(error.details ?? '') ||
    /0 rows/i.test(error.message ?? '')
  );
}

/**
 * ONIT-91: 409 version_conflict с актуальной версией задачи (для повторной
 * попытки после refetch). Если задачу успели удалить — 404.
 */
async function versionConflictResponse(
  supabase: ReturnType<typeof createServerClient>,
  taskId: string,
): Promise<NextResponse> {
  const { data: fresh } = await supabase
    .from('tasks')
    .select('version')
    .eq('id', taskId)
    .maybeSingle();
  if (!fresh) {
    return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
  }
  const currentVersion = (fresh as { version?: number }).version;
  return NextResponse.json(
    {
      error: VERSION_CONFLICT_MESSAGE,
      code: 'version_conflict',
      ...(typeof currentVersion === 'number' ? { current_version: currentVersion } : {}),
    },
    { status: 409 },
  );
}

/**
 * SUB-01: родитель подзадачи (или null, если это самостоятельная задача).
 *
 * Отдельный запрос вместо JOIN: задача уже прочитана, а `maybeSingle` на
 * отсутствующем родителе корректно даёт null — на этом строится запасной путь
 * в `subtaskOwnerRow` (гонка с ON DELETE CASCADE).
 */
async function loadSubtaskParent(
  supabase: ReturnType<typeof createServerClient>,
  parentTaskId: string | null,
): Promise<{ created_by: string | null; assigned_to: string | null; column: string } | null> {
  if (!parentTaskId) return null;
  const { data } = await supabase
    .from('tasks')
    .select('created_by, assigned_to, column')
    .eq('id', parentTaskId)
    .maybeSingle();
  return (data as { created_by: string | null; assigned_to: string | null; column: string } | null) ?? null;
}


// ─── DELETE /api/tasks/[id] — Delete task with cascade cleanup ────────────────

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    // Auth: единая точка извлечения initData из КЛОНА ДО чтения тела.
    const auth = await authenticateRequest(await extractInitData(request));
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const { id: taskId } = await params;
    console.log('[DELETE /api/tasks/:id] Task ID:', taskId);

    const supabase = createServerClient();

    // Verify the task exists and the profile is an active member of the task's
    // own workspace (resource-scoped tenancy). Replaces the fragile
    // `last_active_workspace_id === task.workspace_id` check, which returned 403
    // for valid members once they switched boards (multi-workspace users).
    const { data: taskData, error: taskFetchError } = await supabase
      .from('tasks')
      .select('workspace_id, created_by, assigned_to, column, parent_task_id')
      .eq('id', taskId)
      .maybeSingle();

    if (taskFetchError) {
      return NextResponse.json({ error: taskFetchError.message }, { status: 500 });
    }

    if (!taskData) {
      console.warn('[DELETE /api/tasks/:id] Task not found:', taskId);
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    const taskWorkspaceId = (taskData as any).workspace_id;
    console.log('[DELETE /api/tasks/:id] Task workspace_id:', taskWorkspaceId);

    if (!(await isWorkspaceMember(auth.profileId!, taskWorkspaceId))) {
      console.error('[DELETE /api/tasks/:id] Access denied — not a member of task workspace:', taskWorkspaceId);
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }

    // SUB-01: права на подзадачу считаются по РОДИТЕЛЮ, а не по её собственному
    // created_by. Иначе автор задачи не смог бы удалить подзадачу, добавленную
    // админом, а UI (кнопка по правам на родителе) обещал бы действие, которое
    // сервер отверг бы 403. Подзадача — часть задачи, значит и права на неё
    // принадлежат задаче.
    const ownerRow = (await subtaskOwnerRow(
      taskData as unknown as Parameters<typeof subtaskOwnerRow>[0],
      await loadSubtaskParent(supabase, (taskData as any).parent_task_id as string | null),
    )) ?? (taskData as any);

    // TASK-PERM: удалять задачу может её автор или администратор доски.
    // Исполнитель (assigned_to) правит и двигает, но не удаляет.
    const permission = await getTaskWritePermission(auth.profileId!, {
      workspace_id: taskWorkspaceId as string,
      created_by: ownerRow.created_by ?? null,
      assigned_to: ownerRow.assigned_to ?? null,
      column: ownerRow.column ?? '',
    });

    if (!permission) {
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }

    if (!permission.canDelete) {
      console.error('[DELETE /api/tasks/:id] Access denied — not creator nor admin');
      return NextResponse.json({ error: TASK_FORBIDDEN_DELETE }, { status: 403 });
    }

    console.log('[DELETE /api/tasks/:id] Workspace check passed, proceeding with cascade delete');

    // Каскад вынесен в общий модуль: связи, история колонок и назначений,
    // бинарники вложений из бакета и сама строка задачи. Агентский delete_task
    // обязан чистить ровно то же самое — две копии разойдутся обязательно.
    const cascade = await deleteTaskCascade(
      supabase as unknown as CascadeClient,
      taskId,
    );
    if (cascade.error) {
      console.error('tasks: delete error', cascade.error);
      return NextResponse.json({ error: cascade.error }, { status: 500 });
    }


    // Broadcast task_changed event for flow metrics cache invalidation
    try {
      await supabase
        .channel('flowboard-metrics')
        .send({
          type: 'broadcast',
          event: 'task_changed',
          payload: { workspace_id: taskWorkspaceId },
        });
    } catch {
      // Broadcast is best-effort
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
