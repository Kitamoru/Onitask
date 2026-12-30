'use server';

/**
 * POST /api/attention/queue/action — действие над пунктом очереди «Требует внимания».
 *
 * ONIT-107: `unblocked` + `return_to_work` — снимает блокировку с задачи, блокер
 * которой уже закрыт, и ставит постоянную отметку «обработано» в
 * `attention_item_state`. Без отметки пункт появлялся бы при каждой загрузке.
 *
 * Правила:
 *   · workspace_id из тела не доверяем — членство проверяется по workers (403);
 *   · действуем только по АКТУАЛЬНОМУ пункту: задача должна всё ещё быть в
 *     `orphan_blockers` (иначе 409 — клиент показывал устаревшую очередь);
 *   · права — те же, что на PATCH задачи (`getTaskWritePermission`);
 *   · запись в `tasks` — с CAS по version, чтобы не затереть чужое изменение.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
  getTaskWritePermission,
} from '../../../../../../lib/api-auth';
import { TASK_FORBIDDEN_EDIT } from '@/lib/taskPermissions';
import { validateReassignTarget } from '../../../../../lib/server/attentionActions';

/** Best-effort инвалидация очереди/счётчиков на других клиентах. */
async function broadcastAttentionChanged(supabase: any, payload: Record<string, unknown>): Promise<void> {
  try {
    await supabase.channel('flowboard-metrics').httpSend('task_changed', payload);
  } catch {
    // Действие уже зафиксировано в БД; сбой broadcast не должен ломать ответ.
  }
}

/** Переназначение затрагивает чужие задачи — это операция уровня доски. */
const REASSIGN_FORBIDDEN =
  'Переназначить задачи участника может только владелец или администратор доски';

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(await extractInitData(request));
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const body = await request.json();
    const workspaceId = body.workspace_id as string | undefined;
    const kind = body.kind as string | undefined;
    const refId = body.ref_id as string | undefined;
    const action = body.action as string | undefined;

    if (!workspaceId || !kind || !refId || !action) {
      return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
    }
    const isReturnToWork = kind === 'unblocked' && action === 'return_to_work';
    const isReassign = kind === 'overload' && action === 'reassign';
    // Отложить/вернуть — работают с любым видом пункта (прототип v11).
    const isSnooze = action === 'snooze';
    const isUnsnooze = action === 'unsnooze';
    // Снять задачу с агента, который не справился: исполнитель пустой, сигнал
    // закрывается навсегда.
    const isRelease = kind === 'failed' && action === 'release_task';
    // ONIT-86: остановленная задача — «Продолжить» (на доступном агенте) или
    // «Снять задачу» (вернуть в бэклог без исполнителя).
    const isResume = kind === 'stopped' && action === 'resume';
    const isStoppedRelease = kind === 'stopped' && action === 'release_task';
    if (
      !isReturnToWork &&
      !isReassign &&
      !isSnooze &&
      !isUnsnooze &&
      !isRelease &&
      !isResume &&
      !isStoppedRelease
    ) {
      return NextResponse.json({ error: 'unsupported_action' }, { status: 400 });
    }

    const profileId = auth.profileId!;
    if (!(await isWorkspaceMember(profileId, workspaceId))) {
      return NextResponse.json({ error: 'not_a_member' }, { status: 403 });
    }

    const supabase = createServerClient();
    const anySupabase = supabase as any;

    if (isReassign) {
      return await handleReassign({
        anySupabase,
        profileId,
        workspaceId,
        refId,
        targetWorkerId: body.target_worker_id,
      });
    }

    if (isResume) {
      return await handleResumeStopped({
        anySupabase,
        profileId,
        workspaceId,
        refId,
      });
    }

    if (isStoppedRelease) {
      return await handleReleaseStopped({
        anySupabase,
        profileId,
        workspaceId,
        refId,
      });
    }

    if (isRelease) {
      return await handleReleaseTask({
        anySupabase,
        profileId,
        workspaceId,
        refId,
      });
    }

    if (isSnooze || isUnsnooze) {
      return await handleSnooze({
        anySupabase,
        profileId,
        workspaceId,
        kind,
        refId,
        snooze: isSnooze,
      });
    }

    const { data: taskRow, error: taskError } = await supabase
      .from('tasks')
      .select('id, workspace_id, column, created_by, assigned_to, version')
      .eq('id', refId)
      .maybeSingle();
    if (taskError) {
      console.error('attention/queue/action: task query error', taskError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
    if (!taskRow || taskRow.workspace_id !== workspaceId) {
      return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
    }

    const { data: orphanRow, error: orphanError } = await anySupabase
      .from('orphan_blockers')
      .select('id')
      .eq('id', refId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (orphanError) {
      console.error('attention/queue/action: orphan_blockers query error', orphanError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
    if (!orphanRow) {
      return NextResponse.json({ error: 'item_not_current' }, { status: 409 });
    }

    const permission = await getTaskWritePermission(profileId, {
      workspace_id: workspaceId,
      created_by: (taskRow.created_by as string | null) ?? null,
      assigned_to: (taskRow.assigned_to as string | null) ?? null,
      column: taskRow.column as string,
    });
    if (!permission) {
      return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
    }
    if (!permission.canEdit) {
      return NextResponse.json({ error: TASK_FORBIDDEN_EDIT }, { status: 403 });
    }

    const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
    if (!actor) {
      return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
    }

    const currentVersion = (taskRow.version as number | null) ?? 0;
    const { data: updatedRow, error: updateError } = await supabase
      .from('tasks')
      .update({ is_blocked: false, version: currentVersion + 1 })
      .eq('id', refId)
      .eq('version', currentVersion)
      .select('id')
      .maybeSingle();
    if (updateError) {
      console.error('attention/queue/action: task update error', updateError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
    if (!updatedRow) {
      // Версия успела измениться — задачу правил кто-то ещё.
      return NextResponse.json({ error: 'conflict' }, { status: 409 });
    }

    const nowIso = new Date().toISOString();
    const { error: stateError } = await anySupabase
      .from('attention_item_state')
      .upsert(
        {
          workspace_id: workspaceId,
          item_kind: 'unblocked',
          item_ref: refId,
          processed_at: nowIso,
          processed_by: actor.id,
          updated_at: nowIso,
        },
        { onConflict: 'workspace_id,item_kind,item_ref' },
      );
    if (stateError) {
      console.error('attention/queue/action: state upsert error', stateError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }

    await broadcastAttentionChanged(supabase, {
      workspace_id: workspaceId,
      task_id: refId,
      source: 'attention_return_to_work',
    });
    return NextResponse.json({
      success: true,
      data: { kind: 'unblocked', action: 'return_to_work', ref_id: refId, task_id: refId },
    });
  } catch (err) {
    console.error('attention/queue/action: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}

/**
 * Отложить пункт до завтра / вернуть отложенный в очередь.
 *
 * Отметка живёт в `attention_item_state.snoozed_until` (миграция 165):
 * пока срок не прошёл, пункт не попадает в обычную очередь, но виден
 * во вкладке «Отложенные».
 */
async function handleSnooze(params: {
  anySupabase: any;
  profileId: string;
  workspaceId: string;
  kind: string;
  refId: string;
  snooze: boolean;
}): Promise<NextResponse> {
  const { anySupabase, profileId, workspaceId, kind, refId, snooze } = params;

  if (!(await isWorkspaceMember(profileId, workspaceId))) {
    return NextResponse.json({ error: 'not_a_member' }, { status: 403 });
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
  }

  const { data: existing, error: readError } = await anySupabase
    .from('attention_item_state')
    .select('processed_at, snoozed_until')
    .eq('workspace_id', workspaceId)
    .eq('item_kind', kind)
    .eq('item_ref', refId)
    .maybeSingle();
  if (readError) {
    console.error('attention/queue/action: state read error', readError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  // Обработанный пункт нельзя снова отложить: он закрыт навсегда.
  if (snooze && existing?.processed_at) {
    return NextResponse.json({ error: 'item_not_current' }, { status: 409 });
  }
  if (!snooze && !existing) {
    return NextResponse.json({ error: 'item_not_current' }, { status: 409 });
  }

  const nowIso = new Date().toISOString();
  const snoozedUntil = snooze
    ? new Date(Date.now() + 24 * 3_600_000).toISOString()
    : null;

  const { error: stateError } = await anySupabase.from('attention_item_state').upsert(
    {
      workspace_id: workspaceId,
      item_kind: kind,
      item_ref: refId,
      processed_at: null,
      processed_by: actor.id,
      snoozed_until: snoozedUntil,
      updated_at: nowIso,
    },
    { onConflict: 'workspace_id,item_kind,item_ref' },
  );
  if (stateError) {
    console.error('attention/queue/action: state upsert error', stateError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  await broadcastAttentionChanged(anySupabase, {
    workspace_id: workspaceId,
    item_kind: kind,
    item_ref: refId,
    source: snooze ? 'attention_snooze' : 'attention_unsnooze',
  });
  return NextResponse.json({
    success: true,
    data: {
      kind,
      action: snooze ? 'snooze' : 'unsnooze',
      ref_id: refId,
      snoozed_until: snoozedUntil,
    },
  });
}

/**
 * ONIT-106: переназначить задачи перегруженного участника.
 *
 * Передаются задачи, которые формируют его нагрузку (F-01): назначенные в
 * `in_progress` и те, где он ревьюер в `review`. Подзадачи не трогаем — нагрузка
 * считается по самостоятельным задачам, подзадача наследует нагрузку родителя.
 *
 * version задач намеренно не трогаем: массовый UPDATE не может увеличить
 * колонку, а оптимистичная блокировка клиента сравнивает version только при
 * своей записи — расхождение видно при следующей загрузке.
 */
async function handleReassign(params: {
  anySupabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
  targetWorkerId: unknown;
}): Promise<NextResponse> {
  const { anySupabase, profileId, workspaceId, refId } = params;
  const targetWorkerId = typeof params.targetWorkerId === 'string' ? params.targetWorkerId : '';
  if (!targetWorkerId) {
    return NextResponse.json({ error: 'target_required' }, { status: 400 });
  }

  // Пункт мог закрыться, пока клиент думал: работаем только по актуальной перегрузке.
  const { data: overloadRow, error: overloadError } = await anySupabase
    .from('overloaded_workers')
    .select('id')
    .eq('id', refId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (overloadError) {
    console.error('attention/queue/action: overloaded_workers query error', overloadError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }
  if (!overloadRow) {
    return NextResponse.json({ error: 'item_not_current' }, { status: 409 });
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return NextResponse.json({ error: 'not_a_member' }, { status: 403 });
  }
  if (actor.role !== 'owner' && actor.role !== 'admin') {
    return NextResponse.json({ error: REASSIGN_FORBIDDEN }, { status: 403 });
  }

  const { data: targetRow, error: targetError } = await anySupabase
    .from('workers')
    .select('id, workspace_id, type, is_active')
    .eq('id', targetWorkerId)
    .maybeSingle();
  if (targetError) {
    console.error('attention/queue/action: target worker query error', targetError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  const targetCheck = validateReassignTarget(targetRow, refId, workspaceId);
  if (!targetCheck.ok) {
    return NextResponse.json({ error: targetCheck.error }, { status: 400 });
  }

  const [assignedResult, reviewResult] = await Promise.all([
    anySupabase
      .from('tasks')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('assigned_to', refId)
      .eq('column', 'in_progress')
      .is('parent_task_id', null),
    anySupabase
      .from('tasks')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('reviewer_id', refId)
      .eq('column', 'review')
      .is('parent_task_id', null),
  ]);
  for (const [name, result] of Object.entries({ assigned: assignedResult, review: reviewResult })) {
    if (result.error) {
      console.error(`attention/queue/action: ${name} tasks query error`, result.error);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
  }

  const assignedIds = ((assignedResult.data || []) as Array<{ id: string }>).map((row) => row.id);
  const reviewIds = ((reviewResult.data || []) as Array<{ id: string }>).map((row) => row.id);
  if (assignedIds.length === 0 && reviewIds.length === 0) {
    // Перегрузка есть, а передавать нечего — нагрузку создаёт что-то ещё.
    return NextResponse.json({ error: 'nothing_to_reassign' }, { status: 409 });
  }

  if (assignedIds.length > 0) {
    const { error } = await anySupabase
      .from('tasks')
      .update({ assigned_to: targetWorkerId })
      .in('id', assignedIds);
    if (error) {
      console.error('attention/queue/action: reassign assigned update error', error);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
  }

  if (reviewIds.length > 0) {
    const { error } = await anySupabase
      .from('tasks')
      .update({ reviewer_id: targetWorkerId })
      .in('id', reviewIds);
    if (error) {
      console.error('attention/queue/action: reassign reviewer update error', error);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
  }

  const nowIso = new Date().toISOString();
  const { error: stateError } = await anySupabase.from('attention_item_state').upsert(
    {
      workspace_id: workspaceId,
      item_kind: 'overload',
      item_ref: refId,
      processed_at: nowIso,
      processed_by: actor.id,
      updated_at: nowIso,
    },
    { onConflict: 'workspace_id,item_kind,item_ref' },
  );
  if (stateError) {
    console.error('attention/queue/action: state upsert error', stateError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  await broadcastAttentionChanged(anySupabase, {
    workspace_id: workspaceId,
    source: 'attention_reassign',
  });
  return NextResponse.json({
    success: true,
    data: {
      kind: 'overload',
      action: 'reassign',
      ref_id: refId,
      target_worker_id: targetWorkerId,
      reassigned: { assigned: assignedIds.length, review: reviewIds.length },
    },
  });
}


/**
 * ONIT-110: снять задачу с агента, который не справился.
 *
 * Агент останавливается — задача больше не его: исполнитель пустой
 * (assigned_to = null), сигнал закрывается навсегда (processed_at в
 * attention_item_state). Pending-доставка агенту отменяется, иначе агент
 * заберёт задачу снова — снятый исполнитель вернёлся бы в ту же минуту.
 *
 * Права — те же, что на запись задачи (getTaskWritePermission).
 */
async function handleReleaseTask(params: {
  anySupabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<NextResponse> {
  const { anySupabase, profileId, workspaceId, refId } = params;

  const { data: runRow, error: runError } = await anySupabase
    .from('agent_runs')
    .select('id, task_id, workspace_id, status')
    .eq('id', refId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (runError) {
    console.error('attention/queue/action: agent_runs query error', runError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }
  // Пункт мог закрыться, пока клиент думал: работаем только по актуальному прогону.
  if (!runRow) {
    return NextResponse.json({ error: 'item_not_current' }, { status: 409 });
  }
  const taskId = runRow.task_id as string | null;
  if (!taskId) {
    return NextResponse.json({ error: 'nothing_to_release' }, { status: 409 });
  }

  const { data: taskRow, error: taskError } = await anySupabase
    .from('tasks')
    .select('id, workspace_id, column, created_by, assigned_to, version')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('attention/queue/action: release task query error', taskError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }
  if (!taskRow || taskRow.workspace_id !== workspaceId) {
    return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
  }

  const permission = await getTaskWritePermission(profileId, {
    workspace_id: workspaceId,
    created_by: (taskRow.created_by as string | null) ?? null,
    assigned_to: (taskRow.assigned_to as string | null) ?? null,
    column: taskRow.column as string,
  });
  if (!permission) {
    return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
  }
  if (!permission.canEdit) {
    return NextResponse.json({ error: TASK_FORBIDDEN_EDIT }, { status: 403 });
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
  }

  // Сначала отменяем доставку агенту: ops_lease берёт pending-строку вслепую,
  // без проверки assigned_to — иначе агент забрал бы снятую задачу сразу.
  const { error: outboxError } = await anySupabase
    .from('dispatch_outbox')
    .update({ status: 'failed', error: 'Задача снята с агента' })
    .eq('task_id', taskId)
    .eq('status', 'pending');
  if (outboxError) {
    console.error('attention/queue/action: dispatch_outbox cancel error', outboxError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  const currentVersion = (taskRow.version as number | null) ?? 0;
  const { data: updatedRow, error: updateError } = await anySupabase
    .from('tasks')
    .update({
      assigned_to: null,
      handoff_to: null,
      needs_human: false,
      version: currentVersion + 1,
    })
    .eq('id', taskId)
    .eq('version', currentVersion)
    .select('id')
    .maybeSingle();
  if (updateError) {
    console.error('attention/queue/action: release task update error', updateError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }
  if (!updatedRow) {
    // Версия успела измениться — задачу правил кто-то ещё.
    return NextResponse.json({ error: 'conflict' }, { status: 409 });
  }

  const nowIso = new Date().toISOString();
  const { error: stateError } = await anySupabase.from('attention_item_state').upsert(
    {
      workspace_id: workspaceId,
      item_kind: 'failed',
      item_ref: refId,
      processed_at: nowIso,
      processed_by: actor.id,
      updated_at: nowIso,
    },
    { onConflict: 'workspace_id,item_kind,item_ref' },
  );
  if (stateError) {
    console.error('attention/queue/action: release state upsert error', stateError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  await broadcastAttentionChanged(anySupabase, {
    workspace_id: workspaceId,
    task_id: taskId,
    source: 'attention_release_task',
  });
  return NextResponse.json({
    success: true,
    data: {
      kind: 'failed',
      action: 'release_task',
      ref_id: refId,
      task_id: taskId,
    },
  });
}


interface StoppedTaskRow {
  id: string;
  workspace_id: string;
  column: string;
  created_by: string | null;
  assigned_to: string | null;
  version: number | null;
  metadata: Record<string, unknown> | null;
  active_claim_id: string | null;
}

/**
 * ONIT-86: найти остановленную задачу по ref_id пункта очереди.
 *
 * ref_id — последний execution (stopped_tasks.execution_id), а для задач без
 * исполнения — task_id. Пункт должен быть актуален: задача всё ещё с
 * dispatch_blocked и без открытого claim. Права — как на запись задачи.
 */
async function resolveStoppedTask(params: {
  anySupabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<
  | { ok: true; task: StoppedTaskRow; actor: { id: string } }
  | { ok: false; response: NextResponse }
> {
  const { anySupabase, profileId, workspaceId, refId } = params;

  const { data: executionRow, error: executionError } = await anySupabase
    .from('task_executions')
    .select('id, task_id, workspace_id')
    .eq('id', refId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (executionError) {
    console.error('attention/queue/action: stopped execution query error', executionError);
    return { ok: false, response: NextResponse.json({ error: 'database_error' }, { status: 500 }) };
  }
  const taskId = (executionRow?.task_id as string | undefined) ?? refId;

  const { data: taskRow, error: taskError } = await anySupabase
    .from('tasks')
    .select('id, workspace_id, column, created_by, assigned_to, version, metadata, active_claim_id')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('attention/queue/action: stopped task query error', taskError);
    return { ok: false, response: NextResponse.json({ error: 'database_error' }, { status: 500 }) };
  }
  if (!taskRow || taskRow.workspace_id !== workspaceId) {
    return { ok: false, response: NextResponse.json({ error: 'task_not_found' }, { status: 404 }) };
  }

  const metadata = (taskRow.metadata ?? {}) as Record<string, unknown>;
  if (
    metadata.dispatch_blocked !== true ||
    taskRow.column === 'done' ||
    taskRow.active_claim_id != null
  ) {
    return { ok: false, response: NextResponse.json({ error: 'item_not_current' }, { status: 409 }) };
  }

  const permission = await getTaskWritePermission(profileId, {
    workspace_id: workspaceId,
    created_by: (taskRow.created_by as string | null) ?? null,
    assigned_to: (taskRow.assigned_to as string | null) ?? null,
    column: taskRow.column as string,
  });
  if (!permission) {
    return { ok: false, response: NextResponse.json({ error: 'task_not_found' }, { status: 404 }) };
  }
  if (!permission.canEdit) {
    return { ok: false, response: NextResponse.json({ error: TASK_FORBIDDEN_EDIT }, { status: 403 }) };
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return { ok: false, response: NextResponse.json({ error: 'task_not_found' }, { status: 404 }) };
  }

  return { ok: true, task: taskRow as StoppedTaskRow, actor };
}

/**
 * ONIT-86: «Продолжить» остановленную задачу.
 *
 * Атомарно (RPC): снять dispatch_blocked, назначить исходного доступного
 * агента (или любого доступного с активным коннектором), триггер назначения
 * ставит pending-доставку. Нет доступных агентов → 409 no_available_agent.
 */
async function handleResumeStopped(params: {
  anySupabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<NextResponse> {
  const resolved = await resolveStoppedTask(params);
  if (!resolved.ok) return resolved.response;
  const { task, actor } = resolved;
  const { anySupabase, workspaceId, refId } = params;

  const { data, error } = await anySupabase.rpc('operator_resume_stopped_task', {
    p_workspace_id: workspaceId,
    p_task_id: task.id,
    p_actor_worker_id: actor.id,
  });
  if (error) {
    console.error('attention/queue/action: resume rpc error', error);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  const result = (data ?? null) as Record<string, unknown> | null;
  const rpcError =
    result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string })
      : null;
  if (rpcError?.code) {
    if (rpcError.code === 'no_available_agent') {
      return NextResponse.json({ error: 'no_available_agent' }, { status: 409 });
    }
    if (rpcError.code === 'forbidden') {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }
    if (rpcError.code === 'task_not_found') {
      return NextResponse.json({ error: 'task_not_found' }, { status: 404 });
    }
    if (rpcError.code === 'invalid_request') {
      return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
    }
    return NextResponse.json({ error: 'item_not_current' }, { status: 409 });
  }
  if (!result?.success) {
    console.error('attention/queue/action: resume rpc unexpected result', result);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  await broadcastAttentionChanged(anySupabase, {
    workspace_id: workspaceId,
    task_id: task.id,
    source: 'attention_stopped_resume',
  });
  return NextResponse.json({
    success: true,
    data: {
      kind: 'stopped',
      action: 'resume',
      ref_id: refId,
      task_id: task.id,
      target_worker_id: result.target_worker_id,
      target_agent_name: result.target_agent_name,
    },
  });
}

/**
 * ONIT-86: «Снять задачу» — убрать остановку и исполнителя, задача остаётся
 * в бэклоге без агента. Pending-доставка отменяется, метка dispatch_blocked
 * снимается в том же UPDATE (CAS по version).
 */
async function handleReleaseStopped(params: {
  anySupabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<NextResponse> {
  const resolved = await resolveStoppedTask(params);
  if (!resolved.ok) return resolved.response;
  const { task } = resolved;
  const { anySupabase, workspaceId, refId } = params;

  const { error: outboxError } = await anySupabase
    .from('dispatch_outbox')
    .update({ status: 'failed', error: 'Задача снята человеком' })
    .eq('task_id', task.id)
    .eq('status', 'pending');
  if (outboxError) {
    console.error('attention/queue/action: stopped release outbox error', outboxError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }

  const metadata = { ...((task.metadata ?? {}) as Record<string, unknown>) };
  delete metadata.dispatch_blocked;

  const currentVersion = task.version ?? 0;
  const { data: updatedRow, error: updateError } = await anySupabase
    .from('tasks')
    .update({
      assigned_to: null,
      metadata,
      needs_human: false,
      version: currentVersion + 1,
    })
    .eq('id', task.id)
    .eq('version', currentVersion)
    .select('id')
    .maybeSingle();
  if (updateError) {
    console.error('attention/queue/action: stopped release update error', updateError);
    return NextResponse.json({ error: 'database_error' }, { status: 500 });
  }
  if (!updatedRow) {
    return NextResponse.json({ error: 'conflict' }, { status: 409 });
  }

  await broadcastAttentionChanged(anySupabase, {
    workspace_id: workspaceId,
    task_id: task.id,
    source: 'attention_stopped_release',
  });
  return NextResponse.json({
    success: true,
    data: {
      kind: 'stopped',
      action: 'release_task',
      ref_id: refId,
      task_id: task.id,
    },
  });
}
