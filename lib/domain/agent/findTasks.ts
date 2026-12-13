// lib/domain/agent/findTasks.ts
// Поиск задач по доске. Read-only — квота не списывается.
//
// Поиск идёт через agent_find_tasks (миграция 159, UUID и фильтр колонки — 162):
// изоляция по доске, сверка префикса full_id с префиксом ДОСКИ, точный поиск по
// task_number и по UUID, нечёткий по названию (pg_trgm). Подзадачи скрыты по
// умолчанию — у всех текущих подзадач task_number NULL, поэтому поиск по номеру
// их не находил бы вовсе.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError } from '../../shared/errors';
import { decodeCursor, encodeCursor, type ListCursor } from '../../shared/listCursor';
import { parseListFields } from '../../shared/taskFields';
import { loadTaskFields } from './loadTaskFields';
import type {
  FindTasksParams,
  FindTasksResult,
  DomainResult,
  TaskPreview,
} from '../../shared/types';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const MAX_QUERY_LENGTH = 200;
const VALID_COLUMNS = ['backlog', 'in_progress', 'review', 'done'] as const;

interface FindPayload {
  total?: number;
  truncated?: boolean;
  next_cursor?: ListCursor | null;
  tasks?: Array<Record<string, unknown>>;
}

export async function findTasks(
  params: FindTasksParams
): Promise<DomainResult<FindTasksResult>> {
  const workspaceId = params.key.workspaceId;
  const supabase = getSupabaseClient();

  const query = typeof params.query === 'string' ? params.query.trim() : '';
  if (!query) throw invalidParams('query is required.');
  if (query.length > MAX_QUERY_LENGTH) {
    throw invalidParams(`query is too long (max ${MAX_QUERY_LENGTH} characters).`);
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
  const fields = parseListFields(params.fields);

  // Фильтр по колонке (ONIT-101). Проверяем до RPC: опечатка в колонке должна
  // быть отказом, а не пустой выдачей.
  if (
    params.column !== undefined &&
    !VALID_COLUMNS.includes(params.column as (typeof VALID_COLUMNS)[number])
  ) {
    throw invalidParams(
      `Invalid column. Must be one of: ${VALID_COLUMNS.join(', ')}`
    );
  }

  const { data, error } = await supabase.rpc('agent_find_tasks', {
    p_workspace_id: workspaceId,
    p_query: query,
    p_include_subtasks: params.include_subtasks === true,
    p_limit: limit,
    p_cursor: cursor,
    p_column: params.column ?? null,
  });

  if (error) {
    // Функция отвечает именованными отказами — их нельзя прятать в 500.
    const message = String((error as { message?: unknown }).message ?? '');
    if (message.includes('invalid_prefix')) {
      throw invalidParams(
        'query looks like a full id of another workspace: its prefix does not match this workspace.',
      );
    }
    if (message.includes('empty_query')) throw invalidParams('query is required.');
    if (message.includes('invalid_column')) {
      throw invalidParams(
        `Invalid column. Must be one of: ${VALID_COLUMNS.join(', ')}`
      );
    }
    if (message.includes('invalid_cursor')) {
      throw invalidParams('cursor is not a valid pagination cursor.');
    }
    console.error('Find tasks error:', error);
    throw internalError('Failed to search tasks.');
  }

  if (!data) throw internalError('Failed to search tasks.');

  const payload = data as FindPayload;

  if (payload.truncated === true && !payload.next_cursor) {
    console.error('Find tasks error: truncated search without next_cursor');
    throw internalError('Failed to search tasks.');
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
    full_id: t.full_id as string,
    task_number: (t.task_number as number) ?? 0,
    parent_task_id: (t.parent_task_id as string | null) ?? null,
  }));

  // Запрошенные поля — один запрос на страницу (не N+1).
  if (fields.length > 0 && tasks.length > 0) {
    const values = await loadTaskFields(
      workspaceId,
      tasks.map((t) => t.id),
      fields,
    );
    for (const task of tasks) {
      const row = values.get(task.id);
      if (!row) continue;
      for (const field of fields) {
        (task as unknown as Record<string, unknown>)[field] = row[field] ?? null;
      }
    }
  }

  return {
    success: true,
    tasks,
    total: payload.total ?? tasks.length,
    truncated: payload.truncated === true,
    next_cursor: payload.next_cursor ? encodeCursor(payload.next_cursor) : null,
  };
}
