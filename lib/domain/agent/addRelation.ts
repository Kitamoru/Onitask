// lib/domain/agent/addRelation.ts
// add_relation — явная связь «blocks» между двумя задачами.
//
// Тонкая обёртка над RPC create_task_block_relation (миграция 097): правила
// графа (цикл, вес, синхронизация is_blocked, блокировка воркспейса на время
// проверки) живут в БД и не дублируются здесь. Доменный слой отвечает за то,
// чего RPC не знает: права агента на ОБЕ задачи, потолок владельца ключа,
// заморозку эскалированных задач, открытый execution и аудит.
//
// Порядок проверок единый для всех мутаций (G1): валидация → задачи → права →
// эскалация → открытый execution → дубликат → квота → запись → аудит. Всё, что
// может отказать, проверяется ДО записи: отказ не оставляет следа в данных.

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
  taskEscalated,
  internalError,
} from '../../shared/errors';
import { findTasksWithOpenExecution } from '../../shared/taskExecutions';
import {
  findBlocksRelation,
  readAffectedTask,
  mapCreateRelationError,
} from '../../shared/taskRelations';
import type {
  RelationParams,
  AddRelationResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

const DIRECTIONS = ['blocked_by', 'blocks'] as const;

export async function addRelation(
  params: RelationParams & { dry_run: true },
): Promise<DomainResult<DryRunResult>>;
export async function addRelation(
  params: RelationParams,
): Promise<DomainResult<AddRelationResult>>;
export async function addRelation(
  params: RelationParams,
): Promise<DomainResult<AddRelationResult | DryRunResult>> {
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

  // direction = 'blocked_by': related блокирует task (task ждёт related).
  const fromTaskId =
    params.direction === 'blocked_by' ? params.related_task_id : params.task_id;
  const toTaskId =
    params.direction === 'blocked_by' ? params.task_id : params.related_task_id;

  // --- Обе задачи в этой доске -------------------------------------------------
  // Чужая доска отвечает тем же 404, что и несуществующая задача.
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

  // --- Эскалация: агент обязан остановиться, пока человек не разобрался --------
  if (task.needs_human || related.needs_human) throw taskEscalated();

  // --- Открытый execution ------------------------------------------------------
  // Связь меняет is_blocked и version зависимой задачи — работающий агент
  // потеряет CAS в ops_terminal.
  const busy = await findTasksWithOpenExecution(workspaceId, [task.id, related.id]);
  if (busy.length > 0) {
    const labels = [task, related]
      .filter((row) => busy.includes(row.id))
      .map((row) => `"${row.title}"`);
    throw relationActiveExecution(`an execution is open on ${labels.join(', ')}`);
  }

  // --- Дубликат: идемпотентный ответ без мутации и без аудита -----------------
  const existing = await findBlocksRelation(workspaceId, fromTaskId, toTaskId);
  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'add_relation',
        task_id: params.task_id,
        related_task_id: params.related_task_id,
        direction: params.direction,
        from_task_id: fromTaskId,
        to_task_id: toTaskId,
        already_exists: !!existing,
        relation_id: existing ? existing.id : null,
        changes: existing
          ? null
          : {
              relation_type: 'blocks',
              from_task_id: fromTaskId,
              to_task_id: toTaskId,
              created_by: agentWorkerId,
            },
      },
    };
  }
  if (existing) {
    return {
      success: true,
      relation_id: existing.id,
      already_exists: true,
      affected_task: await readAffectedTask(workspaceId, toTaskId),
    };
  }

  // --- Квота (A-3) ------------------------------------------------------------
  await checkAndDecrementQuota(workspaceId, agentName, 'board');

  // --- Запись через RPC --------------------------------------------------------
  const { data: relationId, error } = await (
    supabase as unknown as {
      rpc: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<{
        data: unknown;
        error: { code?: string; message: string } | null;
      }>;
    }
  ).rpc('create_task_block_relation', {
    p_workspace_id: workspaceId,
    p_from_task_id: fromTaskId,
    p_to_task_id: toTaskId,
    p_created_by: agentWorkerId,
  });

  if (error) {
    if (error.code === '23505') {
      // Гонка: параллельный вызов успел вставить связь — отвечаем как на дубликат.
      const raced = await findBlocksRelation(workspaceId, fromTaskId, toTaskId);
      if (raced) {
        return {
          success: true,
          relation_id: raced.id,
          already_exists: true,
          affected_task: await readAffectedTask(workspaceId, toTaskId),
        };
      }
      throw internalError('Failed to create relation.');
    }
    throw mapCreateRelationError(error.message);
  }

  const createdId = typeof relationId === 'string' ? relationId : null;
  if (!createdId) throw internalError('Failed to create relation.');

  // --- Аудит ------------------------------------------------------------------
  await logAgentEvent(
    workspaceId,
    agentName,
    'add_relation',
    task.id,
    `Linked "${task.title}" (${params.direction}) "${related.title}"`,
    {
      from_task_id: fromTaskId,
      to_task_id: toTaskId,
      related_task_id: related.id,
      direction: params.direction,
      relation_id: createdId,
    },
    null,
  );

  return {
    success: true,
    relation_id: createdId,
    already_exists: false,
    affected_task: await readAffectedTask(workspaceId, toTaskId),
  };
}
