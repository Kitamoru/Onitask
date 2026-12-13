// lib/domain/agent/loadTaskFields.ts
// Догрузка запрошенных полей задачи для листинга (см. lib/shared/taskFields.ts).
//
// Один запрос на страницу: select id, <поля> from tasks where id in (…).
// Не N+1: список id уже собран RPC-функцией, повторный поход в БД — ровно один.
//
// Изоляция по доске обязательна: клиент ходит через service_role, RLS не
// срабатывает, поэтому фильтр workspace_id в запросе — это и граница доски.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { internalError } from '../../shared/errors';
import { listFieldsSelect, type ListField } from '../../shared/taskFields';

/**
 * Возвращает значения запрошенных полей, сгруппированные по id задачи.
 * Поля, которых нет в строке, в карте отсутствуют (не null) — так же, как
 * их нет в самой задаче.
 */
export async function loadTaskFields(
  workspaceId: string,
  taskIds: string[],
  fields: ListField[]
): Promise<Map<string, Record<string, unknown>>> {
  const result = new Map<string, Record<string, unknown>>();
  if (fields.length === 0 || taskIds.length === 0) return result;

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('tasks')
    .select(listFieldsSelect(fields))
    .eq('workspace_id', workspaceId)
    .in('id', taskIds);

  if (error) {
    console.error('Load task fields error:', error);
    throw internalError('Failed to fetch task fields.');
  }

  for (const raw of data ?? []) {
    const row = raw as unknown as Record<string, unknown>;
    const id = row.id;
    if (typeof id !== 'string') continue;
    const values: Record<string, unknown> = {};
    for (const field of fields) {
      if (field in row) values[field] = row[field];
    }
    result.set(id, values);
  }

  return result;
}
