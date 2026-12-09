// lib/domain/agent/getSubtasks.ts
// SUB-01 на агентской поверхности: список подзадач родителя. Read-only — без квоты.
//
// Агент не видит подзадачи в get_tasks_by_column (там фильтр
// `.is('parent_task_id', null)`), поэтому нужен отдельный инструмент — иначе
// агент, разбивший задачу на части, не смог бы их прочитать.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError } from '../../shared/errors';
import { loadAgentTask } from '../../shared/agentTaskAccess';
import type {
  GetSubtasksParams,
  GetSubtasksResult,
  DomainResult,
  SubtaskPreview,
} from '../../shared/types';

export async function getSubtasks(
  params: GetSubtasksParams,
): Promise<DomainResult<GetSubtasksResult>> {
  const workspaceId = params.key.workspaceId;
  const supabase = getSupabaseClient();

  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }

  // Родитель должен существовать в ЭТОЙ доске — иначе 404, а не пустой список:
  // пустой список подтвердил бы, что задача существует, но подзадач нет.
  await loadAgentTask(workspaceId, params.task_id);

  const { data, error } = await supabase
    .from('tasks')
    .select(
      'id, parent_task_id, subtask_index, title, description, "column", assigned_to, reviewer_id, deadline, version',
    )
    .eq('workspace_id', workspaceId)
    .eq('parent_task_id', params.task_id)
    .order('subtask_index', { ascending: true });

  if (error) {
    console.error('Get subtasks error:', error);
    throw internalError('Failed to fetch subtasks.');
  }

  const subtasks: SubtaskPreview[] = [];
  for (const row of data ?? []) {
    subtasks.push({
      id: row.id as string,
      parent_task_id: row.parent_task_id as string,
      subtask_index: (row.subtask_index as number) ?? 0,
      full_id: await resolveFullId(row.id as string),
      title: row.title as string,
      description: (row.description as string | null) ?? null,
      column: row.column as string,
      assigned_to: (row.assigned_to as string | null) ?? null,
      reviewer_id: (row.reviewer_id as string | null) ?? null,
      deadline: (row.deadline as string | null) ?? null,
      version: row.version as number,
    });
  }

  return { success: true, subtasks };
}

/** task_full_id(uuid) — «PREFIX-N-SUB-i»; при любой ошибке null. */
async function resolveFullId(taskId: string): Promise<string | null> {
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
