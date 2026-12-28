// lib/domain/agent/updateTask.ts
// MCP Contract §4.10 — редактирование полей задачи агентом.
//
// Порядок (как в move_task): валидация → загрузка задачи → ПРАВА → эскалация →
// квота → оптимистичный UPDATE по version (INV-09) → agent_events (Memento).
//
// Чего инструмент НЕ умеет намеренно:
//   · менять колонку — это move_task / ops_terminal (INV-04);
//   · снимать needs_human / escalation_reason — решение человека;
//   · назначать reviewer_id — иначе агент обошёл бы согласование;
//   · писать в metadata / cognitive_weight / story_points / handoff_*.

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '../../shared/mcpAuth';
import {
  loadAgentTask,
  loadAgentTaskParent,
  requireAgentWorkerId,
  assertAgentCanEdit,
  keyOwnerFromContext,
  resolveAssigneeWorker,
} from '../../shared/agentTaskAccess';
import {
  invalidParams,
  taskEscalated,
  versionConflict,
  internalError,
  subtaskAssigneeForbidden,
} from '../../shared/errors';
import { canBeSubtaskAssignee } from '@/lib/subtasks';
import { loadTaskSnapshot } from './taskSnapshot';
import type {
  UpdateTaskParams,
  UpdateTaskResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

const VALID_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;

export interface UpdateTaskOptions {
  /** Пакет update_tasks: квота проверяется/списывается один раз на пакет. */
  skipQuota?: boolean;
  /** Пакет update_tasks: аудит пишется одним событием пакета. */
  skipAudit?: boolean;
}

/** CHECK tasks_title_check: char_length(title) BETWEEN 1 AND 500. */
const TITLE_MAX = 500;
/** Потолок на список тегов: защита от мусорного payload, а не продуктовое правило. */
const MAX_TAGS = 50;
const TAG_MAX_LENGTH = 100;

/**
 * Собирает патч из явно переданных полей.
 * `undefined` — поле не передано (не трогаем); `null` — поле снимаем
 * (только deadline и assignee; title/description null не принимают).
 */
export function buildTaskPatch(
  params: UpdateTaskParams,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};

  if (params.title !== undefined) {
    if (typeof params.title !== 'string') {
      throw invalidParams('title must be a string.');
    }
    const title = params.title.trim();
    if (title.length === 0) {
      throw invalidParams('title must not be empty.');
    }
    if (title.length > TITLE_MAX) {
      throw invalidParams(`title must be at most ${TITLE_MAX} characters.`);
    }
    patch.title = title;
  }

  if (params.description !== undefined) {
    if (typeof params.description !== 'string') {
      throw invalidParams(
        'description must be a string (it cannot be cleared; pass a non-empty value).',
      );
    }
    patch.description = params.description;
  }

  if (params.priority !== undefined) {
    if (!VALID_PRIORITIES.includes(params.priority)) {
      throw invalidParams(
        `Invalid priority value. Must be one of: ${VALID_PRIORITIES.join(', ')}`,
      );
    }
    patch.priority = params.priority;
  }

  if (params.deadline !== undefined) {
    if (params.deadline === null) {
      patch.deadline = null;
    } else {
      if (typeof params.deadline !== 'string' || Number.isNaN(Date.parse(params.deadline))) {
        throw invalidParams('Invalid deadline format. Use ISO 8601 or null.');
      }
      patch.deadline = new Date(params.deadline).toISOString();
    }
  }

  if (params.tags !== undefined) {
    if (!Array.isArray(params.tags)) {
      throw invalidParams('tags must be an array of strings.');
    }
    if (params.tags.length > MAX_TAGS) {
      throw invalidParams(`tags must contain at most ${MAX_TAGS} items.`);
    }
    const tags = params.tags.map((tag) => {
      if (typeof tag !== 'string') {
        throw invalidParams('tags must be an array of strings.');
      }
      const trimmed = tag.trim();
      if (trimmed.length === 0 || trimmed.length > TAG_MAX_LENGTH) {
        throw invalidParams(
          `Each tag must be 1-${TAG_MAX_LENGTH} characters.`,
        );
      }
      return trimmed;
    });
    patch.tags = tags;
  }

  if (params.complexity !== undefined) {
    if (![1, 2, 3].includes(params.complexity)) {
      throw invalidParams('Invalid complexity value. Must be 1, 2, or 3.');
    }
    patch.complexity = params.complexity;
  }

  return patch;
}

export async function updateTask(
  params: UpdateTaskParams & { dry_run: true },
  options?: UpdateTaskOptions,
): Promise<DomainResult<DryRunResult>>;
export async function updateTask(
  params: UpdateTaskParams,
  options?: UpdateTaskOptions,
): Promise<DomainResult<UpdateTaskResult>>;
export async function updateTask(
  params: UpdateTaskParams,
  options: UpdateTaskOptions = {},
): Promise<DomainResult<UpdateTaskResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Валидация ------------------------------------------------------------
  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }
  if (typeof params.version !== 'number' || !Number.isInteger(params.version)) {
    throw invalidParams('version is required for update_task (optimistic locking).');
  }

  const patch = buildTaskPatch(params);
  const hasAssignee = params.assignee !== undefined;
  if (Object.keys(patch).length === 0 && !hasAssignee) {
    throw invalidParams(
      'No updatable fields provided. Pass at least one of: title, description, priority, deadline, tags, complexity, assignee.',
    );
  }

  // --- Задача + права --------------------------------------------------------
  const task = await loadAgentTask(workspaceId, params.task_id);
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  const parent = await loadAgentTaskParent(workspaceId, task.parent_task_id);

  // Права ДО квоты: запрещённый вызов не должен списывать лимит мутаций.
  // Владелец ключа — потолок: агент не вправе больше, чем человек, выпустивший ключ.
  assertAgentCanEdit(
    task,
    parent,
    agentWorkerId,
    keyOwnerFromContext(key),
  );

  // escalate_task: агент обязан остановиться, пока человек не разобрался.
  if (task.needs_human) throw taskEscalated();

  // --- Исполнитель ------------------------------------------------------------
  if (hasAssignee) {
    if (params.assignee === null) {
      patch.assigned_to = null;
    } else {
      if (typeof params.assignee !== 'string' || params.assignee.length === 0) {
        throw invalidParams('assignee must be a string or null.');
      }
      const worker = await resolveAssigneeWorker(workspaceId, params.assignee);
      // SUB-01 (ADR-2026-09-30): подзадачу нельзя назначить AI-агенту.
      // Тот же гард, что в PATCH /api/tasks/[id] — иначе назначение агентом
      // увело бы подзадачу в dispatch_outbox мимо фильтра MCP.
      if (task.parent_task_id && !canBeSubtaskAssignee(worker)) {
        throw subtaskAssigneeForbidden();
      }
      patch.assigned_to = worker.id;
    }
  }

  const updatedFields = Object.keys(patch);

  // Memento: снимок ДО по тем же полям (для undo).
  const stateBefore: Record<string, unknown> = { version: task.version };
  for (const field of updatedFields) {
    stateBefore[field] = (task as unknown as Record<string, unknown>)[field] ?? null;
  }

  if (params.dry_run) {
    if (task.version !== params.version) throw versionConflict();
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'update_task',
        task_id: params.task_id,
        version: params.version,
        updated_fields: updatedFields,
        before: stateBefore,
        changes: patch,
      },
    };
  }

  // --- Квота (A-3) -------------------------------------------------------------
  if (!options.skipQuota) {
    await checkAndDecrementQuota(workspaceId, agentName, 'board');
  }

  const updatedAt = new Date().toISOString();
  const { data: updatedRows, error: updateError } = await supabase
    .from('tasks')
    .update({ ...patch, updated_at: updatedAt })
    .eq('workspace_id', workspaceId)
    .eq('id', params.task_id)
    .eq('version', params.version) // INV-09: оптимистичная блокировка
    .select('id');

  if (updateError) {
    console.error('Update task error:', updateError);
    throw internalError('Failed to update task.');
  }
  if (!updatedRows || updatedRows.length === 0) {
    throw versionConflict();
  }

  // Свежая версия и актуальная задача: bump_task_version (046) инкрементирует
  // версию триггером. workspace_id в фильтре — defense in depth: клиент
  // service-role, RLS не сработает.
  //
  // Раньше здесь читалась только версия, и агенту нужен был отдельный
  // get_task_context, чтобы увидеть результат правки. Теперь мутация
  // возвращает саму строку задачи.
  const snapshot = await loadTaskSnapshot(workspaceId, params.task_id);
  const newVersion = snapshot.version;

  // --- Аудит ---------------------------------------------------------------------
  if (!options.skipAudit) {
    await logAgentEvent(
      workspaceId,
      agentName,
      'update_task',
      params.task_id,
      `Updated task fields: ${updatedFields.join(', ')}`,
      { updated_fields: updatedFields },
      stateBefore,
    );
  }

  return {
    success: true,
    task_id: params.task_id,
    version: newVersion,
    updated_fields: updatedFields,
    updated_at: updatedAt,
    task: snapshot,
  };
}
