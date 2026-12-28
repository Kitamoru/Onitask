// lib/domain/agent/moveTask.ts
// MCP Contract v0.8.0 §4.4.
// Breaking v0.8.0: `version` is REQUIRED (optimistic locking, INV-09).
// Effects: atomic column move, is_inbox=false, claim, cascade unblock on done,
//          handoff reset when target claims in_progress.

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '../../shared/mcpAuth';
import { stampTaskMoveActor } from '../../shared/taskMoveActor';
import {
  loadAgentTaskParent,
  requireAgentWorkerId,
  assertAgentCanEdit,
  assertAgentCanClaim,
  keyOwnerFromContext,
} from '../../shared/agentTaskAccess';
import { isReviewBypassBlocked, REVIEW_BYPASS_BLOCKED } from '@/lib/reviewDecision';
import { loadTaskSnapshot } from './taskSnapshot';
import {
  invalidParams,
  taskNotFound,
  alreadyClaimed,
  versionConflict,
  internalError,
  taskEscalated,
  subtaskCompletionRequired,
  DomainError,
} from '../../shared/errors';
import type {
  MoveTaskParams,
  MoveTaskResult,
  DomainResult,
  DryRunResult,
  TaskColumn,
} from '../../shared/types';

const VALID_COLUMNS: TaskColumn[] = ['backlog', 'in_progress', 'review', 'done'];

export async function moveTask(
  params: MoveTaskParams & { dry_run: true }
): Promise<DomainResult<DryRunResult>>;
export async function moveTask(
  params: MoveTaskParams
): Promise<DomainResult<MoveTaskResult>>;
export async function moveTask(
  params: MoveTaskParams
): Promise<DomainResult<MoveTaskResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Validation ------------------------------------------------------------
  // version is REQUIRED in v0.8.0 (guard-level check duplicated here so the
  // domain service is safe when called directly).
  if (
    params.version === undefined ||
    params.version === null ||
    typeof params.version !== 'number'
  ) {
    throw invalidParams('version is required for move_task.');
  }
  if (!params.task_id || !params.target_column) {
    throw invalidParams('task_id and target_column are required.');
  }
  if (!VALID_COLUMNS.includes(params.target_column)) {
    throw invalidParams(
      `Invalid target_column. Must be one of: ${VALID_COLUMNS.join(', ')}`
    );
  }

  // --- Current state -------------------------------------------------------------
  // Квота списывается НИЖЕ — после проверки прав и гвардов, чтобы заведомо
  // запрещённый вызов (чужая задача, подзадача в done) её не тратил.
  const { data: currentTask, error: fetchError } = await supabase
    .from('tasks')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('id', params.task_id)
    .maybeSingle();

  if (fetchError || !currentTask) throw taskNotFound();

  // --- Права (симметрия с UI) ----------------------------------------------------
  // Раньше move_task не проверял владение ВООБЩЕ: любой агент с ключом мог
  // двигать любую задачу доски и «застолбить» чужую нераспределённую через
  // claim. Теперь — то же правило, что у PATCH /api/tasks/[id], плюс потолок
  // по владельцу ключа.
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  const parent = await loadAgentTaskParent(
    workspaceId,
    currentTask.parent_task_id as string | null,
  );
  const owner = keyOwnerFromContext(key);

  if (params.claim) {
    assertAgentCanClaim(currentTask, parent, agentWorkerId, owner);
  } else {
    assertAgentCanEdit(currentTask, parent, agentWorkerId, owner);
  }

  // escalate_task: агент обязан остановиться, пока человек не разобрался.
  if (currentTask.needs_human === true) throw taskEscalated();

  // --- Подзадача в «Сделано» агентом — запрещено (SUB-01) --------------------
  // Подзадачи создаёт и закрывает человек (submit_task → review_action);
  // агент не создаёт подзадачи и не закрывает их (инструменты create_subtask
  // и complete_subtask убраны с агентской поверхности). Человеческий путь
  // этим гвардом не задет: он ходит не через агентскую поверхность.
  if (currentTask.parent_task_id && params.target_column === 'done') {
    throw subtaskCompletionRequired();
  }

  // --- Review approval guard (миграция 049) ---------------------------------
  // Задача без назначенного reviewer в 'review' требует человеческого
  // согласования перед 'done' (кнопка «Согласовать» в Telegram-уведомлении).
  if (
    currentTask.column === 'review' &&
    params.target_column === 'done' &&
    !currentTask.reviewer_id &&
    ((currentTask.metadata ?? {}) as Record<string, unknown>).review_pending ===
      true
  ) {
    throw new DomainError(
      409,
      'review_approval_required',
      'Task is in review and requires human approval before moving to done. Use the Approve button in the Telegram notification.'
    );
  }

  // --- Review approval guard, назначенный ревьюер (REV-02) --------------------
  // Гвард выше ловит только «ревьюер НЕ назначен». Здесь закрываем обратный
  // случай — иначе агент, как и исполнитель в UI, провёл бы задачу мимо
  // назначенного ревьюера. Пропускаем только самого ревьюера (owner/admin у
  // агента роли нет, ctx.role = null).
  // Алиас '@/lib' — исключение для этого файла: предикат намеренно один на
  // UI, HTTP-роут и агента, дублировать правило безопасности нельзя.
  if (
    params.target_column === 'done' &&
    currentTask.column !== 'done' &&
    isReviewBypassBlocked(
      { reviewer_id: currentTask.reviewer_id as string | null },
      {
        workerId: agentWorkerId,
        role: null,
      },
    )
  ) {
    throw new DomainError(409, 'review_approval_required', REVIEW_BYPASS_BLOCKED);
  }


  // --- Claim -----------------------------------------------------------------------
  let claimed = false;
  let assignedTo: string | null = currentTask.assigned_to;

  if (params.claim) {
    if (currentTask.assigned_to && currentTask.assigned_to !== agentWorkerId) {
      throw alreadyClaimed();
    }
    assignedTo = agentWorkerId;
    claimed = true;
  }

  const stateBefore = {
    column: currentTask.column,
    assigned_to: currentTask.assigned_to,
    version: currentTask.version,
    is_inbox: currentTask.is_inbox,
  };

  const updateData: Record<string, unknown> = {
    column: params.target_column,
    is_inbox: false,
    updated_at: new Date().toISOString(),
  };
  if (claimed && assignedTo) {
    updateData.assigned_to = assignedTo;
  }
  // Contract §4.8: claiming in_progress resets pending handoff
  if (
    params.target_column === 'in_progress' &&
    (currentTask.handoff_to !== null || currentTask.handoff_notes !== null)
  ) {
    updateData.handoff_to = null;
    updateData.handoff_notes = null;
  }

  if (params.dry_run) {
    if (currentTask.version !== params.version) throw versionConflict();
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'move_task',
        task_id: params.task_id,
        version: params.version,
        from_column: currentTask.column,
        to_column: params.target_column,
        claimed,
        before: stateBefore,
        changes: updateData,
      },
    };
  }

  // --- Atomic quota (A-3) ------------------------------------------------------
  // Здесь, а не в начале: вызов, отклонённый правами или гвардом выше, квоту
  // не списывает.
  await checkAndDecrementQuota(workspaceId, agentName);

  // --- Optimistic update (INV-09): WHERE id AND version ------------------------------
  const { data: updatedRows, error: updateError } = await supabase
    .from('tasks')
    .update(updateData)
    .eq('workspace_id', workspaceId)
    .eq('id', params.task_id)
    .eq('version', params.version) // optimistic lock
    .select('id, version');

  if (updateError) {
    console.error('Move task update error:', updateError);
    throw internalError('Failed to move task.');
  }
  if (!updatedRows || updatedRows.length === 0) {
    throw versionConflict();
  }

  // Актор перемещения (HIST-ACTOR): версия из RETURNING — версия ПОСЛЕ
  // перемещения (bump_task_version инкрементит её до триггера истории).
  await stampTaskMoveActor(supabase, {
    taskId: params.task_id,
    taskVersion: (updatedRows[0]?.version as number | undefined) ?? null,
    actorWorkerId: agentWorkerId,
    source: 'move_task',
  });

  // Fresh version (DB trigger may bump atomically) + актуальная задача.
  // Раньше читалась только версия, и результат перемещения приходилось
  // запрашивать отдельным get_task_context.
  const snapshot = await loadTaskSnapshot(workspaceId, params.task_id);
  const newVersion = snapshot.version;

  // --- Cascade unblock on done (A-12) ---------------------------------------------------
  let unblockedIds: string[] = [];
  if (params.target_column === 'done') {
    const { data: edges } = await supabase
      .from('task_relations')
      .select('to_task_id')
      .eq('workspace_id', workspaceId)
      .eq('from_task_id', params.task_id)
      .eq('relation_type', 'blocks');

    for (const edge of edges ?? []) {
      const downstreamId = edge.to_task_id as string;
      // Downstream task is unblocked when NO blocker remains outside done
      const { data: remainingBlockers } = await supabase
        .from('task_relations')
        .select(
          'from_task_id, tasks!task_relations_from_task_id_fkey(column)'
        )
        .eq('workspace_id', workspaceId)
        .eq('to_task_id', downstreamId)
        .eq('relation_type', 'blocks');

      const stillBlocked = (remainingBlockers ?? []).some((b) => {
        const col = (b as Record<string, unknown>).tasks as
          | { column?: string }
          | undefined;
        return col?.column && col.column !== 'done';
      });

      if (!stillBlocked) unblockedIds.push(downstreamId);
    }
  }

  // --- Memento / audit trail ---------------------------------------------------------------
  await logAgentEvent(
    workspaceId,
    agentName,
    'move_task',
    params.task_id,
    `Moved task ${params.task_id} from ${currentTask.column} to ${params.target_column}${params.reason ? ': ' + params.reason : ''}`,
    {
      from_column: currentTask.column,
      to_column: params.target_column,
      reason: params.reason ?? null,
      claimed,
    },
    stateBefore
  );

  return {
    success: true,
    task_id: params.task_id,
    new_column: params.target_column,
    claimed,
    version: newVersion,
    moved_at: new Date().toISOString(),
    unblocked_ids: unblockedIds,
    task: snapshot,
  };
}