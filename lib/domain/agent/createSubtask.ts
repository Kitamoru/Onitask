// lib/domain/agent/createSubtask.ts
// SUB-01 на агентской поверхности: подзадача = строка tasks с parent_task_id.
//
// Правила берутся из ТОГО ЖЕ чистого модуля src/lib/subtasks.ts, что и
// POST /api/tasks/[id]/subtasks — иначе агент и человек разошлись бы в лимитах,
// нумерации позиций и правилах назначения.
//
// Отличия от человеческого роута (осознанные):
//   · created_by = воркер агента (подзадачу создал агент);
//   · source = 'mcp' (CHECK tasks_source_check), а не 'manual';
//   · права — assertAgentCanEdit по РОДИТЕЛЮ (агент не админ).

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '../../shared/mcpAuth';
import {
  loadAgentTask,
  requireAgentWorkerId,
  assertAgentCanEdit,
  keyOwnerFromContext,
  resolveAssigneeWorker,
} from '../../shared/agentTaskAccess';
import {
  invalidParams,
  taskEscalated,
  internalError,
  subtaskAssigneeForbidden,
  subtaskLimitReached,
} from '../../shared/errors';
import {
  MAX_SUBTASKS,
  SUBTASK_INITIAL_COLUMN,
  canBeSubtaskAssignee,
  nextSubtaskIndex,
  normalizeSubtaskTitle,
  resolveSubtaskReviewerId,
  validateSubtaskParent,
} from '@/lib/subtasks';
import type {
  CreateSubtaskParams,
  CreateSubtaskResult,
  DomainResult,
  SubtaskPreview,
} from '../../shared/types';

export async function createSubtask(
  params: CreateSubtaskParams,
): Promise<DomainResult<CreateSubtaskResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  if (!params.parent_task_id || typeof params.parent_task_id !== 'string') {
    throw invalidParams('parent_task_id is required.');
  }

  // Минутного лимита здесь нет намеренно (2026-12-10): планирование создаёт
  // десятки подзадач подряд, и лимит 50/мин ронял его посреди работы. Остаются
  // дневная квота мутаций (checkAndDecrementQuota) и потолок 10 подзадач.

  // --- Родитель + права ----------------------------------------------------------
  const parentTask = await loadAgentTask(workspaceId, params.parent_task_id);

  // Один уровень вложенности: подзадача для подзадачи запрещена.
  const parentProblem = validateSubtaskParent(parentTask);
  if (parentProblem) throw invalidParams(parentProblem);

  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  // Права считаются по РОДИТЕЛЮ (subtaskOwnerRow / getTaskPermission) и
  // ограничены правами владельца ключа.
  assertAgentCanEdit(parentTask, null, agentWorkerId, keyOwnerFromContext(key));

  if (parentTask.needs_human) throw taskEscalated();

  // --- Содержание ------------------------------------------------------------------
  const title = normalizeSubtaskTitle(params.title);
  if (!title) throw invalidParams('title is required for a subtask.');

  const description =
    typeof params.description === 'string' && params.description.trim()
      ? params.description.trim()
      : title;

  // --- Исполнитель: только активный человек этой доски (ADR-2026-09-30) ---------
  let assignedTo: string | null = null;
  if (params.assignee !== undefined && params.assignee !== null) {
    if (typeof params.assignee !== 'string' || params.assignee.length === 0) {
      throw invalidParams('assignee must be a non-empty string.');
    }
    const worker = await resolveAssigneeWorker(workspaceId, params.assignee);
    if (!canBeSubtaskAssignee(worker)) throw subtaskAssigneeForbidden();
    assignedTo = worker.id;
  }

  // --- Ревьюер — автор РОДИТЕЛЯ, и только если он человек ------------------------
  const { data: parentAuthor } = await supabase
    .from('workers')
    .select('id, type')
    .eq('id', parentTask.created_by ?? '')
    .maybeSingle();
  const reviewerId = resolveSubtaskReviewerId({
    id: (parentAuthor?.id as string | null) ?? null,
    type: (parentAuthor?.type as 'human' | 'agent' | null) ?? null,
  });

  // --- Лимит 10 — ДО INSERT, чтобы отвечать 409, а не падать на CHECK ------------
  const { data: siblings, error: siblingsError } = await supabase
    .from('tasks')
    .select('subtask_index')
    .eq('parent_task_id', params.parent_task_id);

  if (siblingsError) {
    console.error('Subtask siblings query error:', siblingsError);
    throw internalError('Failed to read existing subtasks.');
  }

  const existingIndexes = (siblings ?? []).map(
    (row) => row.subtask_index as number | null,
  );
  if (existingIndexes.length >= MAX_SUBTASKS) {
    throw subtaskLimitReached(MAX_SUBTASKS);
  }
  // max+1, а не count+1: удаление подзадачи не должно сдвигать позиции.
  const subtaskIndex = nextSubtaskIndex(existingIndexes);

  // --- Срок: только валидная дата, невалидную не «угадываем» ---------------------
  let deadline: string | null = null;
  if (typeof params.deadline === 'string' && params.deadline.trim()) {
    const parsed = new Date(params.deadline);
    if (Number.isNaN(parsed.getTime())) {
      throw invalidParams('Invalid deadline format. Use ISO 8601.');
    }
    deadline = parsed.toISOString();
  }

  // --- Квота (A-3) -----------------------------------------------------------------
  await checkAndDecrementQuota(workspaceId, agentName, 'board');

  const { data: created, error: insertError } = await supabase
    .from('tasks')
    .insert({
      workspace_id: workspaceId,
      title,
      description,
      column: SUBTASK_INITIAL_COLUMN,
      is_inbox: false,
      parent_task_id: params.parent_task_id,
      subtask_index: subtaskIndex,
      assigned_to: assignedTo,
      reviewer_id: reviewerId,
      deadline,
      cognitive_weight: 1,
      source: 'mcp',
      created_by: agentWorkerId,
    })
    .select('id, version')
    .single();

  if (insertError || !created) {
    console.error('Create subtask insert error:', insertError);
    // 23505 — гонка по (parent_task_id, subtask_index).
    if (insertError?.code === '23505') {
      throw invalidParams('Subtask position conflict; retry.');
    }
    throw internalError('Failed to create subtask.');
  }

  const subtaskId = created.id as string;

  await logAgentEvent(
    workspaceId,
    agentName,
    'create_subtask',
    subtaskId,
    `Created subtask: ${title}`,
    {
      parent_task_id: params.parent_task_id,
      subtask_index: subtaskIndex,
      assigned_to: assignedTo,
      reviewer_id: reviewerId,
    },
    null,
  );

  const preview: SubtaskPreview = {
    id: subtaskId,
    parent_task_id: params.parent_task_id,
    subtask_index: subtaskIndex,
    full_id: await resolveSubtaskFullId(subtaskId),
    title,
    description,
    column: SUBTASK_INITIAL_COLUMN,
    assigned_to: assignedTo,
    reviewer_id: reviewerId,
    deadline,
    version: (created.version as number) ?? 1,
  };

  return { success: true, subtask: preview };
}

/**
 * task_full_id(uuid) — «PREFIX-N-SUB-i». Функция не обязана быть доступна
 * вызывающему, поэтому ошибка деградирует в null, а не роняет создание
 * (подзадача уже записана).
 */
async function resolveSubtaskFullId(taskId: string): Promise<string | null> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase.rpc('task_full_id', {
      p_task_id: taskId,
    });
    if (error) return null;
    return (data as string | null) ?? null;
  } catch {
    return null;
  }
}
