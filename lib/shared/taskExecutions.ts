// lib/shared/taskExecutions.ts
// Открытые исполнения задач — общий гард для инструментов, которые меняют
// состояние задачи «под ногами» у работающего агента.
//
// Зачем. Добавление и снятие связи пересчитывают tasks.is_blocked зависимой
// задачи, а триггер trg_bump_task_version поднимает её version. Агент, у
// которого открыт execution (ops_lease → ops_terminal), несёт CAS-версию из
// лизы: если версия уедет, его терминал упадёт с version_conflict. Поэтому
// связь запрещена, пока у затронутой задачи есть открытое исполнение.
//
// Что считается открытым: task_executions.status = 'open' (Arch 0.9 work unit).
// Hosted-runtime прогон (agent_runs) идёт под тем же execution_id и закрывается
// вместе с ним, поэтому отдельная проверка agent_runs не нужна — а её «зависшие»
// строки (до свипера) давали бы ложные отказы.

import { getSupabaseClient } from './mcpAuth';
import { internalError } from './errors';

/**
 * id задач из списка, у которых есть открытое исполнение.
 *
 * Fail-closed: ошибка чтения не «пропускает» проверку, а роняет вызов —
 * мутация под открытым execution опаснее, чем отказ.
 */
export async function findTasksWithOpenExecution(
  workspaceId: string,
  taskIds: string[],
): Promise<string[]> {
  if (taskIds.length === 0) return [];

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('task_executions')
    .select('task_id')
    .eq('workspace_id', workspaceId)
    .eq('status', 'open')
    .in('task_id', taskIds);

  if (error) {
    console.error('Open execution lookup error:', error);
    throw internalError('Failed to check open executions.');
  }

  return Array.from(
    new Set(((data ?? []) as Array<{ task_id: string }>).map((row) => row.task_id)),
  );
}
