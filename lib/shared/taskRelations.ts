// lib/shared/taskRelations.ts
// Общие чтения графа связей для add_relation / remove_relation.
//
// Запись всегда идёт через RPC (create_task_block_relation /
// delete_task_block_relation, миграция 097) — здесь только чтение, чтобы оба
// инструмента не разошлись в том, что считают «той же связью».

import { getSupabaseClient } from './mcpAuth';
import {
  relationSelfLink,
  relationTaskDone,
  circularDependency,
  taskNotFound,
  internalError,
} from './errors';
import type { RelationAffectedTask } from './types';

export interface BlocksRelationRow {
  id: string;
  created_by: string | null;
}

/** Связь from→to типа 'blocks' в этом воркспейсе или null. */
export async function findBlocksRelation(
  workspaceId: string,
  fromTaskId: string,
  toTaskId: string,
): Promise<BlocksRelationRow | null> {
  const supabase = getSupabaseClient();
  const { data } = await supabase
    .from('task_relations')
    .select('id, created_by')
    .eq('workspace_id', workspaceId)
    .eq('from_task_id', fromTaskId)
    .eq('to_task_id', toTaskId)
    .eq('relation_type', 'blocks')
    .maybeSingle();
  if (!data) return null;
  return {
    id: data.id as string,
    created_by: (data.created_by as string | null) ?? null,
  };
}

/** Состояние зависимой задачи (to_task_id) после изменения графа. */
export async function readAffectedTask(
  workspaceId: string,
  taskId: string,
): Promise<RelationAffectedTask | null> {
  const supabase = getSupabaseClient();
  const { data } = await supabase
    .from('tasks')
    .select('id, is_blocked, version')
    .eq('workspace_id', workspaceId)
    .eq('id', taskId)
    .maybeSingle();
  if (!data) return null;
  return {
    id: data.id as string,
    is_blocked: Boolean(data.is_blocked),
    version: (data.version as number) ?? 0,
  };
}

/**
 * Ошибки RPC create_task_block_relation → конверт агентской поверхности.
 * Общий для add_relation и create_task(blocked_by): правила графа живут в БД,
 * а текст отказа агент должен получить один и тот же с обоих путей.
 */
export function mapCreateRelationError(message: string) {
  switch (message) {
    case 'task_cannot_block_itself':
      return relationSelfLink();
    case 'blocker_already_done':
      return relationTaskDone('the blocker task is already done');
    case 'dependent_already_done':
      return relationTaskDone('the dependent task is already done');
    case 'circular_dependency':
      return circularDependency();
    case 'task_not_in_workspace':
      return taskNotFound();
    default:
      return internalError('Failed to create relation.');
  }
}
