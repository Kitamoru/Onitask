// lib/domain/agent/createTasks.ts
// create_tasks — пакетное создание задач (ONIT-93).
//
// Один вызов MCP = один запрос к rate limit и одна единица квоты work на пакет.
// Каждый элемент обрабатывается независимо: ошибка одного не отменяет
// остальные. blocked_by может ссылаться на temp_key другого элемента пакета;
// такие элементы создаются в топологическом порядке.

import {
  checkTaskCreationRateLimit,
  checkAndDecrementQuota,
  logAgentEvent,
} from '../../shared/mcpAuth';
import { DomainError, invalidParams, toDomainError } from '../../shared/errors';
import { createTask } from './createTask';
import type {
  BatchItemError,
  CreateTaskBatchItem,
  CreateTaskParams,
  CreateTasksItemResult,
  CreateTasksParams,
  CreateTasksResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

const MAX_BATCH_ITEMS = 50;
const TEMP_KEY_MAX = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tempKeyOf(item: CreateTaskBatchItem): string | null {
  return typeof item?.temp_key === 'string' && item.temp_key.trim()
    ? item.temp_key.trim()
    : null;
}

export async function createTasks(
  params: CreateTasksParams & { dry_run: true },
): Promise<DomainResult<DryRunResult>>;
export async function createTasks(
  params: CreateTasksParams,
): Promise<DomainResult<CreateTasksResult>>;
export async function createTasks(
  params: CreateTasksParams,
): Promise<DomainResult<CreateTasksResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;

  if (!Array.isArray(params.tasks)) throw invalidParams('tasks must be an array.');
  const tasks = params.tasks as CreateTaskBatchItem[];
  if (tasks.length < 1) throw invalidParams('tasks must contain at least 1 item.');
  if (tasks.length > MAX_BATCH_ITEMS) {
    throw invalidParams(`tasks must contain at most ${MAX_BATCH_ITEMS} items.`);
  }

  // temp_key должен быть уникальным и непустым: иначе ссылки blocked_by
  // неоднозначны. Это ошибка формы пакета — до любых записей.
  const tempKeys = new Map<string, number>();
  for (let i = 0; i < tasks.length; i++) {
    const item = tasks[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalidParams(`tasks[${i}] must be an object.`);
    }
    if (item.temp_key !== undefined) {
      if (typeof item.temp_key !== 'string' || !item.temp_key.trim()) {
        throw invalidParams(`tasks[${i}].temp_key must be a non-empty string.`);
      }
      const tk = item.temp_key.trim();
      if (tk.length > TEMP_KEY_MAX) {
        throw invalidParams(`tasks[${i}].temp_key must be at most ${TEMP_KEY_MAX} characters.`);
      }
      if (tempKeys.has(tk)) throw invalidParams(`Duplicate temp_key "${tk}" in batch.`);
      tempKeys.set(tk, i);
    }
  }

  const itemErrors = new Map<number, BatchItemError>();
  const deps = new Map<number, number>();
  const dependents = new Map<number, number[]>();

  for (let i = 0; i < tasks.length; i++) {
    const rawBlockedBy = tasks[i].blocked_by;
    if (rawBlockedBy === undefined) continue;
    if (typeof rawBlockedBy !== 'string' || !rawBlockedBy.trim()) {
      itemErrors.set(i, invalidParams('blocked_by must be a task UUID or temp_key.').toBody());
      continue;
    }
    const ref = rawBlockedBy.trim();
    if (tempKeys.has(ref)) {
      const dep = tempKeys.get(ref)!;
      if (dep === i) {
        itemErrors.set(
          i,
          invalidParams(`Task cannot be blocked by itself (temp_key "${ref}").`).toBody(),
        );
        continue;
      }
      deps.set(i, dep);
      const list = dependents.get(dep) ?? [];
      list.push(i);
      dependents.set(dep, list);
    } else if (!UUID_RE.test(ref)) {
      itemErrors.set(
        i,
        invalidParams(`blocked_by "${ref}" is not a task UUID or temp_key in this batch.`).toBody(),
      );
    }
  }

  // Топологический порядок: блокер создаётся раньше зависимой задачи.
  const order: number[] = [];
  const indegree = new Map<number, number>();
  for (let i = 0; i < tasks.length; i++) indegree.set(i, deps.has(i) ? 1 : 0);
  const queue: number[] = [];
  for (let i = 0; i < tasks.length; i++) {
    if ((indegree.get(i) ?? 0) === 0) queue.push(i);
  }
  while (queue.length > 0) {
    const idx = queue.shift()!;
    order.push(idx);
    for (const child of dependents.get(idx) ?? []) {
      const next = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  for (let i = 0; i < tasks.length; i++) {
    if (!order.includes(i) && !itemErrors.has(i)) {
      itemErrors.set(i, invalidParams('Circular temp_key dependency in batch.').toBody());
    }
  }

  // Лимит запросов: один пакет = один запрос (не по числу элементов).
  await checkTaskCreationRateLimit(workspaceId, agentName, key.maxTasksPerMinute);

  // Квота: одна единица work на пакет (при dry_run не списывается).
  if (!params.dry_run) {
    await checkAndDecrementQuota(workspaceId, agentName, 'work');
  }

  const resultsByIndex: Array<Record<string, unknown>> = new Array(tasks.length);
  const createdTempKeys = new Map<string, string>();
  const previewedTempKeys = new Set<string>();
  const createdTaskIds: string[] = [];
  let successCount = 0;
  let failedCount = 0;

  const fail = (index: number, item: CreateTaskBatchItem, error: BatchItemError) => {
    itemErrors.set(index, error);
    resultsByIndex[index] = {
      index,
      temp_key: tempKeyOf(item),
      success: false,
      error,
    };
    failedCount++;
  };

  for (const index of order) {
    const item = tasks[index];
    if (itemErrors.has(index)) {
      resultsByIndex[index] = {
        index,
        temp_key: tempKeyOf(item),
        success: false,
        error: itemErrors.get(index),
      };
      failedCount++;
      continue;
    }

    const tempKey = tempKeyOf(item);
    const rawBlockedBy =
      typeof item.blocked_by === 'string' ? item.blocked_by.trim() : undefined;
    let effectiveBlockedBy = rawBlockedBy;
    let tempBlockerKey: string | null = null;

    if (rawBlockedBy && tempKeys.has(rawBlockedBy)) {
      if (params.dry_run) {
        if (!previewedTempKeys.has(rawBlockedBy)) {
          fail(
            index,
            item,
            new DomainError(
              409,
              'blocker_failed',
              `Blocked-by task with temp_key "${rawBlockedBy}" was not planned successfully.`,
            ).toBody(),
          );
          continue;
        }
        tempBlockerKey = rawBlockedBy;
        effectiveBlockedBy = undefined;
      } else {
        const resolvedId = createdTempKeys.get(rawBlockedBy);
        if (!resolvedId) {
          fail(
            index,
            item,
            new DomainError(
              409,
              'blocker_failed',
              `Blocked-by task with temp_key "${rawBlockedBy}" was not created successfully.`,
            ).toBody(),
          );
          continue;
        }
        effectiveBlockedBy = resolvedId;
      }
    }

    const base: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
    delete base.temp_key;
    delete base.dry_run;
    delete base.idempotency_key;

    try {
      if (params.dry_run) {
        const itemParams = {
          ...base,
          key,
          agentName,
          blocked_by: effectiveBlockedBy,
          dry_run: true as const,
        } as CreateTaskParams & { dry_run: true };
        const res = await createTask(itemParams, {
          skipRateLimit: true,
          skipQuota: true,
          skipAudit: true,
          tempBlockerKey,
          batchSize: tasks.length,
        });
        if (!res.success) {
          fail(index, item, res.error);
          continue;
        }
        resultsByIndex[index] = {
          index,
          temp_key: tempKey,
          success: true,
          preview: res.preview,
        };
        if (tempKey) previewedTempKeys.add(tempKey);
        successCount++;
      } else {
        const itemParams = {
          ...base,
          key,
          agentName,
          blocked_by: effectiveBlockedBy,
        } as CreateTaskParams;
        const res = await createTask(itemParams, {
          skipRateLimit: true,
          skipQuota: true,
          skipAudit: true,
          batchSize: tasks.length,
        });
        if (!res.success) {
          fail(index, item, res.error);
          continue;
        }
        resultsByIndex[index] = {
          index,
          temp_key: tempKey,
          success: true,
          task: res.task,
        };
        if (tempKey) createdTempKeys.set(tempKey, res.task.task_id);
        createdTaskIds.push(res.task.task_id);
        successCount++;
      }
    } catch (err) {
      fail(index, item, toDomainError(err).toBody());
    }
  }

  for (let i = 0; i < tasks.length; i++) {
    if (!resultsByIndex[i]) {
      const error = itemErrors.get(i) ?? {
        code: 500,
        type: 'internal_error',
        message: 'Batch item was not processed.',
      };
      resultsByIndex[i] = {
        index: i,
        temp_key: tempKeyOf(tasks[i]),
        success: false,
        error,
      };
      failedCount++;
    }
  }

  const results = resultsByIndex as unknown as CreateTasksItemResult[];

  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'create_tasks',
        results: resultsByIndex,
        would_create_count: successCount,
        failed_count: failedCount,
      },
    };
  }

  if (successCount > 0) {
    await logAgentEvent(
      workspaceId,
      agentName,
      'create_tasks',
      null,
      `Created tasks: ${successCount}`,
      {
        created_count: successCount,
        failed_count: failedCount,
        created_task_ids: createdTaskIds,
      },
      null,
    );
  }

  return {
    success: true,
    results,
    created_count: successCount,
    failed_count: failedCount,
  };
}
