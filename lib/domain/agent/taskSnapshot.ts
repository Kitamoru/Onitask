// lib/domain/agent/taskSnapshot.ts
// Актуальная задача в ответе мутации (update_task / move_task).
//
// Зачем. Мутация возвращала только task_id и version. Чтобы узнать новое
// состояние (колонку, исполнителя, дедлайн), агент обязан был звать
// get_task_context вторым запросом — две сетевые операции на одну правку.
// Теперь мутация возвращает саму строку задачи.
//
// full_id не колонка tasks: display-id собирает RPC task_full_id (миграция 139)
// — «PREFIX-N» или «PREFIX-N-SUB-i» для подзадачи. Сбой расчёта не роняет
// ответ: поле просто null.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { internalError } from '../../shared/errors';
import type { TaskSnapshot } from '../../shared/types';

const SNAPSHOT_COLUMNS =
  'id, title, "column", version, priority, deadline, tags, complexity, ' +
  'assigned_to, reviewer_id, is_inbox, is_blocked, needs_human, updated_at';

/**
 * Свежая строка задачи после мутации.
 * Бросает 500, если строка не читается: ответ без актуальной версии вводит
 * агента в заблуждение сильнее, чем явная ошибка.
 */
export async function loadTaskSnapshot(
  workspaceId: string,
  taskId: string
): Promise<TaskSnapshot> {
  const supabase = getSupabaseClient();

  const { data, error } = await supabase
    .from('tasks')
    .select(SNAPSHOT_COLUMNS)
    .eq('workspace_id', workspaceId)
    .eq('id', taskId)
    .maybeSingle();

  if (error || !data) {
    console.error('Task snapshot error:', error);
    throw internalError('Failed to load updated task.');
  }

  const fullId = await resolveFullId(taskId);

  const row = data as unknown as Record<string, unknown>;

  return {
    id: row.id as string,
    full_id: fullId,
    title: row.title as string,
    column: row.column as string,
    version: row.version as number,
    priority: row.priority as string,
    deadline: (row.deadline as string | null) ?? null,
    tags: (row.tags as string[]) ?? [],
    complexity: (row.complexity as number | null) ?? null,
    assigned_to: (row.assigned_to as string | null) ?? null,
    reviewer_id: (row.reviewer_id as string | null) ?? null,
    is_inbox: row.is_inbox === true,
    is_blocked: row.is_blocked === true,
    needs_human: row.needs_human === true,
    updated_at: (row.updated_at as string | null) ?? '',
  };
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
