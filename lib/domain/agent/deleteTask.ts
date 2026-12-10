// lib/domain/agent/deleteTask.ts
// Удаление задачи агентом — НЕОБРАТИМО.
//
// Порядок: валидация → задача → ПРАВА → эскалация → version (CAS) → следы
// человека → квота → каскад → аудит.
//
// Почему такой порядок. Всё, что может отказать, проверяется ДО списания квоты
// и до любой записи: запрещённый вызов не должен ни стоить агенту лимита, ни
// оставлять след в данных.
//
// Почему «следы человека» — отдельный гард. version (CAS) ловит только правки
// полей задачи: добавление комментария или вложения версию не поднимает, но
// удаление унесло бы их вместе с задачей. Поэтому любое человеческое участие
// блокирует удаление целиком, а не переносится молча.
//
// Аудит пишется с task_id = null: agent_events.task_id → tasks.id ON DELETE
// CASCADE, и событие с id удалённой задачи исчезло бы вместе с ней.

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
  getTaskById,
} from '../../shared/mcpAuth';
import {
  loadAgentTask,
  loadAgentTaskParent,
  requireAgentWorkerId,
  assertAgentCanDelete,
  keyOwnerFromContext,
} from '../../shared/agentTaskAccess';
import {
  invalidParams,
  taskEscalated,
  versionConflict,
  taskHasHumanActivity,
  internalError,
} from '../../shared/errors';
import {
  deleteTaskCascade,
  type CascadeClient,
} from '../../shared/taskCascade';
import type {
  DeleteTaskParams,
  DeleteTaskResult,
  DomainResult,
} from '../../shared/types';

export async function deleteTask(
  params: DeleteTaskParams,
): Promise<DomainResult<DeleteTaskResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Валидация --------------------------------------------------------------
  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }
  if (typeof params.version !== 'number' || !Number.isInteger(params.version)) {
    throw invalidParams('version is required for delete_task (optimistic locking).');
  }

  // --- Задача + права ---------------------------------------------------------
  const task = await loadAgentTask(workspaceId, params.task_id);
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  const parent = await loadAgentTaskParent(workspaceId, task.parent_task_id);

  // canDelete = автор или админ (UI). Агент не админ → только свои задачи.
  // Владелец ключа — потолок: агент не вправе больше, чем человек, выпустивший ключ.
  assertAgentCanDelete(
    task,
    parent,
    agentWorkerId,
    keyOwnerFromContext(key),
  );

  // escalate_task: агент обязан остановиться, пока человек не разобрался.
  if (task.needs_human) throw taskEscalated();

  // INV-09: нельзя удалить задачу, которую человек успел поправить.
  if (task.version !== params.version) throw versionConflict();

  // --- Следы человека ---------------------------------------------------------
  // Принцип: удаление уносит с задачей только то, что создал сам агент. Любой
  // след другого автора (включая NULL — авторство не установлено) блокирует
  // удаление целиком, fail-closed.
  const { data: subtaskRows } = await supabase
    .from('tasks')
    .select('id, created_by')
    .eq('workspace_id', workspaceId)
    .eq('parent_task_id', params.task_id);
  const subtasks = (subtaskRows ?? []) as Array<{
    id: string;
    created_by: string | null;
  }>;
  const subtaskIds = subtasks.map((row) => row.id);

  // Чужая подзадача — чужой вклад: каскад унёс бы её вместе с родителем.
  if (subtasks.some((row) => (row.created_by ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it has subtasks created by someone else — ask a human to delete or reassign them first',
    );
  }

  // Комментарии: блокируют только ЧУЖИЕ. Собственные комментарии агента
  // удаляются вместе с задачей (иначе агент, отчитавшийся о работе, не смог бы
  // убрать свою же задачу).
  const taskScope = [params.task_id, ...subtaskIds];
  const { data: commentRows } = await supabase
    .from('task_comments')
    .select('id, author_id')
    .eq('workspace_id', workspaceId)
    .in('task_id', taskScope)
    .is('deleted_at', null);
  const comments = (commentRows ?? []) as Array<{
    id: string;
    author_id: string | null;
  }>;
  if (comments.some((row) => (row.author_id ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it has comments written by someone else — ask a human to review them first',
    );
  }

  // Вложения: блокируют только ЧУЖИЕ. uploaded_by = воркер агента (MCP-путь
  // ops_terminal и hosted-runtime пишут его с 2026-12-10); NULL — авторство не
  // установлено, считается чужим.
  const { data: attachmentRows } = await supabase
    .from('task_attachments')
    .select('id, uploaded_by')
    .eq('workspace_id', workspaceId)
    .in('task_id', taskScope);
  const attachments = (attachmentRows ?? []) as Array<{
    id: string;
    uploaded_by: string | null;
  }>;
  if (attachments.some((row) => (row.uploaded_by ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it has attachments uploaded by someone else — ask a human to remove them first',
    );
  }

  // Связь затрагивает ДРУГУЮ задачу: удаление молча пересчитало бы её
  // блокировки. Связь уходит с задачей, только если её создал этот агент И
  // вторая задача тоже создана агентом (A4).
  const { data: relationRows } = await supabase
    .from('task_relations')
    .select('id, from_task_id, to_task_id, created_by')
    .eq('workspace_id', workspaceId)
    .or(`from_task_id.eq.${params.task_id},to_task_id.eq.${params.task_id}`);
  const relations = (relationRows ?? []) as Array<{
    id: string;
    from_task_id: string;
    to_task_id: string;
    created_by: string | null;
  }>;

  if (relations.some((row) => (row.created_by ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it is linked to another task by a relation created by someone else',
    );
  }

  const otherTaskIds = Array.from(
    new Set(
      relations.map((row) =>
        row.from_task_id === params.task_id ? row.to_task_id : row.from_task_id,
      ),
    ),
  );
  if (otherTaskIds.length > 0) {
    const { data: otherRows } = await supabase
      .from('tasks')
      .select('id, created_by')
      .eq('workspace_id', workspaceId)
      .in('id', otherTaskIds);
    const others = (otherRows ?? []) as Array<{
      id: string;
      created_by: string | null;
    }>;
    if (others.some((row) => (row.created_by ?? null) !== agentWorkerId)) {
      throw taskHasHumanActivity(
        'it is linked to a task created by someone else — removing the task would silently change that task\'s blockers; remove the relation first (remove_relation) or ask a human',
      );
    }
  }

  // --- Квота (A-3) ------------------------------------------------------------
  await checkAndDecrementQuota(workspaceId, agentName);

  // Снимок ДО удаления: единственное, что останется от задачи в аудите.
  const snapshot = await getTaskById(workspaceId, params.task_id);

  // --- Каскад -----------------------------------------------------------------
  const cascade = await deleteTaskCascade(
    supabase as unknown as CascadeClient,
    params.task_id,
  );
  if (cascade.error) {
    console.error('Delete task error:', cascade.error);
    throw internalError('Failed to delete task.');
  }

  const deletedAt = new Date().toISOString();

  // --- Аудит ------------------------------------------------------------------
  // task_id = null: FK ON DELETE CASCADE унёс бы событие вместе с задачей.
  await logAgentEvent(
    workspaceId,
    agentName,
    'delete_task',
    null,
    `Deleted task: ${task.title}`,
    {
      deleted_task_id: params.task_id,
      version: params.version,
      subtask_ids: cascade.subtaskIds,
      relation_ids: cascade.relationIds,
      attachment_paths: cascade.attachmentPaths,
      deleted_at: deletedAt,
    },
    (snapshot as Record<string, unknown> | null) ?? null,
  );

  return {
    success: true,
    task_id: params.task_id,
    deleted_subtask_ids: cascade.subtaskIds,
    deleted_relation_ids: cascade.relationIds,
    deleted_at: deletedAt,
  };
}
