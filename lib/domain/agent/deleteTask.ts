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
  internalError,
} from '../../shared/errors';
import {
  deleteTaskCascade,
  type CascadeClient,
} from '../../shared/taskCascade';
import { assertNoForeignActivity } from '../../shared/taskActivity';
import type {
  DeleteTaskParams,
  DeleteTaskResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

export async function deleteTask(
  params: DeleteTaskParams & { dry_run: true },
): Promise<DomainResult<DryRunResult>>;
export async function deleteTask(
  params: DeleteTaskParams,
): Promise<DomainResult<DeleteTaskResult>>;
export async function deleteTask(
  params: DeleteTaskParams,
): Promise<DomainResult<DeleteTaskResult | DryRunResult>> {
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
  // удаление целиком, fail-closed. Правило одно на оба пути, которые уносят
  // задачу: delete_task и undo(create_task | create_subtask).
  await assertNoForeignActivity(supabase, {
    workspaceId,
    taskId: params.task_id,
    agentWorkerId,
  });

  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'delete_task',
        task_id: params.task_id,
        version: params.version,
        task: {
          id: task.id,
          title: task.title,
          column: task.column,
          version: task.version,
        },
      },
    };
  }

  // --- Квота (A-3) ------------------------------------------------------------
  await checkAndDecrementQuota(workspaceId, agentName, 'board');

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
