// lib/domain/agent/updateTasks.ts
// update_tasks — пакетное редактирование полей задач (ONIT-93).
//
// Один вызов = одна единица квоты board на пакет. Каждый элемент независим:
// ошибка одного (валидация, права, version_conflict) не отменяет остальные.

import { checkAndDecrementQuota, logAgentEvent } from '../../shared/mcpAuth';
import { invalidParams, toDomainError } from '../../shared/errors';
import { updateTask } from './updateTask';
import type {
  BatchItemError,
  DomainResult,
  DryRunResult,
  UpdateTaskBatchItem,
  UpdateTaskParams,
  UpdateTasksItemResult,
  UpdateTasksParams,
  UpdateTasksResult,
} from '../../shared/types';

const MAX_BATCH_ITEMS = 50;

function taskIdOf(item: unknown): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const value = (item as Record<string, unknown>).task_id;
  return typeof value === 'string' && value ? value : null;
}

export async function updateTasks(
  params: UpdateTasksParams & { dry_run: true },
): Promise<DomainResult<DryRunResult>>;
export async function updateTasks(
  params: UpdateTasksParams,
): Promise<DomainResult<UpdateTasksResult>>;
export async function updateTasks(
  params: UpdateTasksParams,
): Promise<DomainResult<UpdateTasksResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;

  const raw = Array.isArray(params.updates)
    ? params.updates
    : Array.isArray(params.tasks)
      ? params.tasks
      : null;
  if (!raw) throw invalidParams('updates must be an array.');
  const updates = raw as UpdateTaskBatchItem[];
  if (updates.length < 1) throw invalidParams('updates must contain at least 1 item.');
  if (updates.length > MAX_BATCH_ITEMS) {
    throw invalidParams(`updates must contain at most ${MAX_BATCH_ITEMS} items.`);
  }

  // Одна единица board-квоты на пакет, не на элемент.
  if (!params.dry_run) {
    await checkAndDecrementQuota(workspaceId, agentName, 'board');
  }

  const resultsByIndex: Array<Record<string, unknown>> = new Array(updates.length);
  const updatedTaskIds: string[] = [];
  let successCount = 0;
  let failedCount = 0;

  for (let index = 0; index < updates.length; index++) {
    const item = updates[index];
    const taskId = taskIdOf(item);
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      const error: BatchItemError = {
        code: 400,
        type: 'invalid_params',
        message: 'Update item must be an object.',
      };
      resultsByIndex[index] = { index, task_id: null, success: false, error };
      failedCount++;
      continue;
    }

    const base: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
    delete base.dry_run;
    delete base.idempotency_key;

    try {
      if (params.dry_run) {
        const itemParams = {
          ...base,
          key,
          agentName,
          dry_run: true as const,
        } as UpdateTaskParams & { dry_run: true };
        const res = await updateTask(itemParams, { skipQuota: true, skipAudit: true });
        if (!res.success) {
          resultsByIndex[index] = { index, task_id: taskId, success: false, error: res.error };
          failedCount++;
          continue;
        }
        resultsByIndex[index] = {
          index,
          task_id: taskId,
          success: true,
          preview: res.preview,
        };
        successCount++;
      } else {
        const itemParams = {
          ...base,
          key,
          agentName,
        } as UpdateTaskParams;
        const res = await updateTask(itemParams, { skipQuota: true, skipAudit: true });
        if (!res.success) {
          resultsByIndex[index] = { index, task_id: taskId, success: false, error: res.error };
          failedCount++;
          continue;
        }
        const { success: _success, ...resultFields } = res;
        resultsByIndex[index] = {
          index,
          ...resultFields,
          success: true,
        };
        updatedTaskIds.push(res.task_id);
        successCount++;
      }
    } catch (err) {
      const error = toDomainError(err).toBody();
      resultsByIndex[index] = { index, task_id: taskId, success: false, error };
      failedCount++;
    }
  }

  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'update_tasks',
        results: resultsByIndex,
        would_update_count: successCount,
        failed_count: failedCount,
      },
    };
  }

  if (successCount > 0) {
    await logAgentEvent(
      workspaceId,
      agentName,
      'update_tasks',
      null,
      `Updated tasks: ${successCount}`,
      {
        updated_count: successCount,
        failed_count: failedCount,
        updated_task_ids: updatedTaskIds,
      },
      null,
    );
  }

  const results = resultsByIndex as unknown as UpdateTasksItemResult[];
  return {
    success: true,
    results,
    updated_count: successCount,
    failed_count: failedCount,
  };
}
