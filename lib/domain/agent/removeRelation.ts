// lib/domain/agent/removeRelation.ts
// remove_relation — снятие связи «blocks», созданной ЭТИМ агентом.
//
// Симметрично add_relation (решение 2026-12-10): права проверяются на ОБЕ
// задачи (создатель или исполнитель + потолок владельца ключа), открытый
// execution запрещает снятие. Отличие одно и осознанное: снять можно только
// связь, созданную самим агентом (created_by = воркер агента). Чужой блокер
// агент не снимает — «агент не разблокирует себя» сохраняется, а NULL-авторство
// считается чужим (fail-closed).
//
// Запись — через RPC delete_task_block_relation: он сам пересчитывает
// is_blocked зависимой задачи.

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
} from '../../shared/agentTaskAccess';
import {
  invalidParams,
  relationSelfLink,
  relationActiveExecution,
  relationNotOwned,
  relationNotForTask,
  taskEscalated,
  internalError,
} from '../../shared/errors';
import { findTasksWithOpenExecution } from '../../shared/taskExecutions';
import {
  findBlocksRelation,
  readAffectedTask,
} from '../../shared/taskRelations';
import type {
  RelationParams,
  RemoveRelationResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

const DIRECTIONS = ['blocked_by', 'blocks'] as const;

export async function removeRelation(
  params: RelationParams & { dry_run: true },
): Promise<DomainResult<DryRunResult>>;
export async function removeRelation(
  params: RelationParams,
): Promise<DomainResult<RemoveRelationResult>>;
export async function removeRelation(
  params: RelationParams,
): Promise<DomainResult<RemoveRelationResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Валидация --------------------------------------------------------------
  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }
  if (!params.related_task_id || typeof params.related_task_id !== 'string') {
    throw invalidParams('related_task_id is required.');
  }
  if (!DIRECTIONS.includes(params.direction)) {
    throw invalidParams("direction must be 'blocked_by' or 'blocks'.");
  }
  if (params.task_id === params.related_task_id) throw relationSelfLink();

  const fromTaskId =
    params.direction === 'blocked_by' ? params.related_task_id : params.task_id;
  const toTaskId =
    params.direction === 'blocked_by' ? params.task_id : params.related_task_id;

  // --- Обе задачи в этой доске -------------------------------------------------
  const task = await loadAgentTask(workspaceId, params.task_id);
  const related = await loadAgentTask(workspaceId, params.related_task_id);

  // --- Права на ОБЕ задачи + потолок владельца ключа ---------------------------
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  const owner = keyOwnerFromContext(key);
  assertAgentCanEdit(
    task,
    await loadAgentTaskParent(workspaceId, task.parent_task_id),
    agentWorkerId,
    owner,
  );
  assertAgentCanEdit(
    related,
    await loadAgentTaskParent(workspaceId, related.parent_task_id),
    agentWorkerId,
    owner,
  );

  // --- Авторство связи ---------------------------------------------------------
  // NULL (авторство не установлено) считается чужим — fail-closed.
  const relation = await findBlocksRelation(workspaceId, fromTaskId, toTaskId);
  if (relation && (relation.created_by ?? null) !== agentWorkerId) {
    throw relationNotOwned();
  }

  // --- Эскалация ---------------------------------------------------------------
  if (task.needs_human || related.needs_human) throw taskEscalated();

  // --- Открытый execution ------------------------------------------------------
  const busy = await findTasksWithOpenExecution(workspaceId, [task.id, related.id]);
  if (busy.length > 0) {
    const labels = [task, related]
      .filter((row) => busy.includes(row.id))
      .map((row) => `"${row.title}"`);
    throw relationActiveExecution(`an execution is open on ${labels.join(', ')}`);
  }

  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'remove_relation',
        task_id: params.task_id,
        related_task_id: params.related_task_id,
        direction: params.direction,
        from_task_id: fromTaskId,
        to_task_id: toTaskId,
        relation_id: relation ? relation.id : null,
        already_removed: !relation,
        changes: relation ? { remove_relation_id: relation.id } : null,
      },
    };
  }

  // --- Связи уже нет: идемпотентный ответ без мутации и без аудита -------------
  if (!relation) {
    return {
      success: true,
      relation_id: null,
      already_removed: true,
      affected_task: await readAffectedTask(workspaceId, toTaskId),
    };
  }

  // --- Квота (A-3) ------------------------------------------------------------
  await checkAndDecrementQuota(workspaceId, agentName, 'board');

  // --- Запись через RPC --------------------------------------------------------
  const { data, error } = await (
    supabase as unknown as {
      rpc: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<{
        data: unknown;
        error: { code?: string; message: string } | null;
      }>;
    }
  ).rpc('delete_task_block_relation', {
    p_workspace_id: workspaceId,
    p_task_id: task.id,
    p_relation_id: relation.id,
  });

  if (error) {
    if (error.message === 'relation_not_found') {
      // Гонка: связь сняли параллельно — тот же идемпотентный ответ.
      return {
        success: true,
        relation_id: null,
        already_removed: true,
        affected_task: await readAffectedTask(workspaceId, toTaskId),
      };
    }
    if (error.message === 'relation_not_for_task') throw relationNotForTask();
    throw internalError('Failed to remove relation.');
  }

  const payload = (data ?? {}) as {
    relation_id?: string;
    affected_task?: { id?: string; is_blocked?: boolean; version?: number };
  };

  // --- Аудит ------------------------------------------------------------------
  await logAgentEvent(
    workspaceId,
    agentName,
    'remove_relation',
    task.id,
    `Unlinked "${task.title}" (${params.direction}) "${related.title}"`,
    {
      from_task_id: fromTaskId,
      to_task_id: toTaskId,
      related_task_id: related.id,
      direction: params.direction,
      relation_id: relation.id,
    },
    null,
  );

  return {
    success: true,
    relation_id: payload.relation_id ?? relation.id,
    already_removed: false,
    affected_task: payload.affected_task?.id
      ? {
          id: payload.affected_task.id,
          is_blocked: Boolean(payload.affected_task.is_blocked),
          version: payload.affected_task.version ?? 0,
        }
      : await readAffectedTask(workspaceId, toTaskId),
  };
}

