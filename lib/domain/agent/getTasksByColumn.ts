// lib/domain/agent/getTasksByColumn.ts
// MCP Contract v0.8.0 §4.1. Read-only — no quota.
// Smart Backlog: blocking_value = depth-1 downstream tasks unlocked by completion.
//
// С 2026-12-10 листинг идёт через agent_list_tasks_by_column (миграция 158), а
// не через PostgREST-выборку. Что это закрывает:
//  · молчаливую обрезку: раньше limit был ≤ 50 и ответ не говорил, что задач
//    больше. Теперь максимум 200, а total/truncated/next_cursor присутствуют
//    всегда;
//  · сортировку по blocking_value ПОСЛЕ пагинации: раньше «лучшая» задача
//    выбиралась из первых 20 строк колонки, а не из всей колонки;
//  · нестабильный порядок: ключ сортировки теперь всегда заканчивается на
//    (created_at, id), поэтому страницы не перемешиваются и не повторяются;
//  · N+1: blocking_value считался отдельным count-запросом на каждую задачу.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError } from '../../shared/errors';
import {
  decodeCursor,
  encodeCursor,
  type ListCursor,
} from '../../shared/listCursor';
import { parseListFields, type ListField } from '../../shared/taskFields';
import { loadTaskFields } from './loadTaskFields';
import type {
  GetTasksByColumnParams,
  GetTasksByColumnResult,
  DomainResult,
  TaskPreview,
} from '../../shared/types';

const VALID_COLUMNS = ['backlog', 'in_progress', 'review', 'done'] as const;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

interface ListingPayload {
  total?: number;
  truncated?: boolean;
  next_cursor?: ListCursor | null;
  tasks?: Array<Record<string, unknown>>;
}

export async function getTasksByColumn(
  params: GetTasksByColumnParams
): Promise<DomainResult<GetTasksByColumnResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  if (!params.column || !VALID_COLUMNS.includes(params.column)) {
    throw invalidParams(
      `Invalid column. Must be one of: ${VALID_COLUMNS.join(', ')}`
    );
  }

  const rawLimit = params.limit ?? DEFAULT_LIMIT;
  if (
    typeof rawLimit !== 'number' ||
    !Number.isInteger(rawLimit) ||
    rawLimit < 1
  ) {
    throw invalidParams('limit must be a positive integer.');
  }
  const limit = Math.min(rawLimit, MAX_LIMIT);

  const cursor = params.cursor ? decodeCursor(params.cursor) : null;

  // fields: произвольные поля задачи по белому списку (lib/shared/taskFields.ts).
  // Неизвестное значение — отказ, а не молчаливый ответ без поля: агент решил
  // бы, что у задачи нет описания.
  //
  // description приходит из RPC (agent_list_tasks_by_column, p_include_description)
  // — он уже лежит в строке, отдельный запрос не нужен. Остальные поля
  // догружаются одним запросом на страницу.
  const fields = parseListFields(params.fields);
  const includeDescription = fields.includes('description');
  const extraFields = fields.filter((f) => f !== 'description');

  // assigned_to_me → воркер агента (INV-04 auto-create мог ещё не отработать).
  let agentWorkerId: string | null = null;
  if (params.assigned_to_me) {
    const { data: worker } = await supabase
      .from('workers')
      .select('id')
      // Agent workers use prefixed source_id per Master Spec §6.2 ('agent::<name>')
      .eq('source_id', `agent::${agentName}`)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (!worker) {
      return {
        success: true,
        tasks: [],
        total: 0,
        truncated: false,
        next_cursor: null,
      };
    }
    agentWorkerId = worker.id as string;
  }

  // Подзадачи (SUB-01), фильтр по доске и колонке, total и курсор — всё внутри
  // функции: одна выборка вместо N+1.
  const { data, error } = await supabase.rpc('agent_list_tasks_by_column', {
    p_workspace_id: workspaceId,
    p_column: params.column,
    p_agent_worker_id: agentWorkerId,
    p_sort_by_blocking_value: params.sort_by_blocking_value === true,
    p_limit: limit,
    p_cursor: cursor,
    p_include_description: includeDescription,
  });

  if (error || !data) {
    console.error('Get tasks error:', error);
    throw internalError('Failed to fetch tasks.');
  }

  const payload = data as ListingPayload;

  // truncated без курсора — противоречивый ответ: агент не смог бы листать
  // дальше. Лучше отказ, чем тихая потеря хвоста.
  if (payload.truncated === true && !payload.next_cursor) {
    console.error('Get tasks error: truncated listing without next_cursor');
    throw internalError('Failed to fetch tasks.');
  }

  const tasks: TaskPreview[] = (payload.tasks ?? []).map((t) => ({
    id: t.id as string,
    title: t.title as string,
    column: t.column as string,
    assigned_to: (t.assigned_to as string | null) ?? null,
    reviewer_id: (t.reviewer_id as string | null) ?? null,
    version: t.version as number,
    is_inbox: t.is_inbox as boolean,
    is_blocked: t.is_blocked as boolean,
    // full_id не колонка tasks: префикс доски + task_number, считает функция.
    full_id: t.full_id as string,
    task_number: (t.task_number as number) ?? 0,
    ...(typeof t.blocking_value === 'number'
      ? { blocking_value: t.blocking_value }
      : {}),
    // Ключа description в ответе нет вовсе, если fields его не запрашивал.
    ...('description' in t ? { description: (t.description as string | null) ?? null } : {}),
  }));

  // Остальные запрошенные поля — один запрос на страницу (не N+1).
  if (extraFields.length > 0 && tasks.length > 0) {
    const values = await loadTaskFields(
      workspaceId,
      tasks.map((t) => t.id),
      extraFields,
    );
    for (const task of tasks) {
      const row = values.get(task.id);
      if (!row) continue;
      for (const field of extraFields) {
        (task as unknown as Record<string, unknown>)[field] = row[field] ?? null;
      }
    }
  }

  return {
    success: true,
    tasks,
    total: payload.total ?? tasks.length,
    truncated: payload.truncated === true,
    next_cursor: payload.next_cursor
      ? encodeCursor(payload.next_cursor)
      : null,
  };
}