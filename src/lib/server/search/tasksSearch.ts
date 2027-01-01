// src/lib/server/search/tasksSearch.ts
// Общая серверная логика поиска по задачам: /api/search и доменный тул
// search_workspace. Лексика — RPC search_tasks_lexical; семантика — Edge
// task-search (service_role, e5-large, гейт INV-15 внутри Edge); RRF-слияние —
// существующий mergeSearchResults (src/lib/search.ts).
// По ошибкам: lexical/workspace data errors → { ok:false }; семантика всегда
// деградирует до лексики (reason/warning), как и раньше в /api/search.

import {
  hasActiveFilters,
  matchesTaskFilters,
  mergeTaskFilters,
  parseTaskFilters,
} from '../../../../lib/taskFilters';
import { parseSearchQuery } from '../../../../lib/searchQuery';
import { mergeSearchResults, shouldRunSemantic } from '@/lib/search';

const MAX_QUERY_CHARS = 200;
const DEFAULT_SEMANTIC_TIMEOUT_MS = 15_000;
const TOOL_SEMANTIC_TIMEOUT_MS = 7_000;

export type TaskSearchMode = 'lexical' | 'semantic' | 'both';

export interface TaskSearchRequest {
  supabase: any;
  workspaceIds: string[];
  query: string;
  mode: TaskSearchMode;
  limit: number;
  /** Сырые фильтры тела запроса (TaskFilters); валидируются parseTaskFilters. */
  filters?: unknown;
  profileId?: string | null;
  displayName?: string | null;
  semanticTimeoutMs?: number;
}

export type TaskSearchResult =
  | {
      ok: true;
      items: Array<Record<string, unknown>>;
      reason: string | null;
      /** false — в ответе /api/search не добавлять поле reason (как раньше при пустом effectiveQuery). */
      include_reason: boolean;
      warnings: string[];
    }
  | { ok: false; status: number; error: string };

/** Ранняя (чистая) проверка запроса/фильтров до походов в БД. */
export function prevalidateTaskSearch(
  queryRaw: unknown,
  filtersRaw: unknown,
): { ok: true; query: string } | { ok: false; status: number; error: string } {
  const parsedFilters = parseTaskFilters(filtersRaw);
  if (!parsedFilters.ok) return { ok: false, status: 400, error: 'invalid_filters' };
  const query = typeof queryRaw === 'string' ? queryRaw.trim() : '';
  if (!query && !parsedFilters.active) return { ok: false, status: 400, error: 'empty_query' };
  if (query.length > MAX_QUERY_CHARS) return { ok: false, status: 400, error: 'query_too_long' };
  return { ok: true, query };
}

function mapLexicalRow(
  row: Record<string, unknown>,
  prefixByWorkspace: Map<string, string>,
): Record<string, unknown> {
  const workspaceId = String(row.workspace_id);
  return {
    id: String(row.id),
    workspace_id: workspaceId,
    title: typeof row.title === 'string' ? row.title : '',
    task_number: typeof row.task_number === 'number' ? row.task_number : null,
    column: typeof row.column_name === 'string' ? row.column_name : null,
    priority: typeof row.priority === 'string' ? row.priority : null,
    channel: typeof row.channel === 'string' ? row.channel : 'trgm',
    prefix: prefixByWorkspace.get(workspaceId) ?? null,
  };
}

export async function searchTasksServer(req: TaskSearchRequest): Promise<TaskSearchResult> {
  const parsedFilters = parseTaskFilters(req.filters);
  if (!parsedFilters.ok) return { ok: false, status: 400, error: 'invalid_filters' };
  const query = typeof req.query === 'string' ? req.query.trim() : '';
  if (!query && !parsedFilters.active) return { ok: false, status: 400, error: 'empty_query' };
  if (query.length > MAX_QUERY_CHARS) return { ok: false, status: 400, error: 'query_too_long' };
  const workspaceIds = req.workspaceIds;
  if (workspaceIds.length === 0) {
    return { ok: true, items: [], reason: null, include_reason: false, warnings: [] };
  }
  const supabase = req.supabase;

  const { data: workspaceRows, error: workspaceError } = await supabase
    .from('workspaces')
    .select('id, task_prefix')
    .in('id', workspaceIds);
  if (workspaceError) return { ok: false, status: 500, error: 'database_error' };
  const prefixByWorkspace = new Map<string, string>(
    ((workspaceRows ?? []) as Array<{ id: string; task_prefix: string | null }>).map((row) => [
      row.id,
      row.task_prefix ?? 'TASK',
    ]),
  );

  const { data: workerDirectoryRows, error: workerDirectoryError } = await supabase
    .from('workers')
    .select('id, display_name, source_id')
    .in('workspace_id', workspaceIds)
    .eq('type', 'human')
    .eq('is_active', true);
  if (workerDirectoryError) return { ok: false, status: 500, error: 'database_error' };

  const parsedQuery = parseSearchQuery(query, {
    workers: ((workerDirectoryRows ?? []) as Array<Record<string, unknown>>)
      .filter((row) => typeof row.id === 'string' && typeof row.display_name === 'string')
      .map((row) => ({
        id: row.id as string,
        displayName: row.display_name as string,
        sourceId: typeof row.source_id === 'string' ? row.source_id : null,
      })),
    currentProfileId: req.profileId ?? null,
    currentAliases: req.displayName ? [req.displayName] : [],
  });
  const effectiveQuery = parsedQuery.textQuery;
  const combinedFilters = mergeTaskFilters(parsedFilters.filters, parsedQuery.filters);
  const combinedActive = hasActiveFilters(combinedFilters);
  if (!effectiveQuery && !combinedActive) {
    return { ok: false, status: 400, error: 'empty_query' };
  }

  const runLexical = async (): Promise<
    { ok: true; items: Array<Record<string, unknown>> } | { ok: false }
  > => {
    const { data, error } = await supabase.rpc('search_tasks_lexical', {
      p_workspace_ids: workspaceIds,
      p_query: effectiveQuery,
      p_limit: req.limit,
      p_filters: combinedFilters,
    });
    if (error) {
      console.error('searchTasksServer: lexical rpc error', error);
      return { ok: false };
    }
    return {
      ok: true,
      items: ((data ?? []) as Array<Record<string, unknown>>).map((row) =>
        mapLexicalRow(row, prefixByWorkspace),
      ),
    };
  };

  const runSemantic = async (
    timeoutMs: number,
  ): Promise<{ items: Array<Record<string, unknown>>; reason: string | null }> => {
    if (!effectiveQuery) return { items: [], reason: null };
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceRoleKey) return { items: [], reason: 'no_config' };
    try {
      const res = await fetch(url + '/functions/v1/task-search', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + serviceRoleKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: effectiveQuery, workspace_ids: workspaceIds, limit: req.limit }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return { items: [], reason: 'edge_' + res.status };
      }
      const payload = (await res.json()) as { items?: unknown; reason?: string };
      let items: Array<Record<string, unknown>> = Array.isArray(payload.items)
        ? (payload.items as Array<Record<string, unknown>>).map((item) => ({
            ...item,
            prefix: prefixByWorkspace.get(String(item.workspace_id)) ?? null,
          }))
        : [];
      if (combinedActive && items.length > 0) {
        const ids = items.map((item) => String(item.id ?? '')).filter(Boolean);
        const { data: taskRows, error: filterRowsError } = await supabase
          .from('tasks')
          .select(
            'id, assigned_to, created_by, reviewer_id, handoff_to, "column", priority, tags, deadline, sprint_id',
          )
          .in('id', ids);
        if (filterRowsError) {
          console.error('searchTasksServer: semantic filter query error', filterRowsError);
          return { items: [], reason: 'filter_error' };
        }
        const byId = new Map<string, Record<string, unknown>>(
          ((taskRows ?? []) as Array<Record<string, unknown>>).map((row) => [
            String(row.id),
            row,
          ]),
        );
        items = items.filter((item) => {
          const row = byId.get(String(item.id));
          if (!row) return false;
          return matchesTaskFilters(
            {
              assigned_to: (row.assigned_to as string | null) ?? null,
              created_by: (row.created_by as string | null) ?? null,
              reviewer_id: (row.reviewer_id as string | null) ?? null,
              handoff_to: (row.handoff_to as string | null) ?? null,
              column: (row.column as string | null) ?? null,
              priority: (row.priority as string | null) ?? null,
              tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
              deadline: (row.deadline as string | null) ?? null,
              sprint_id: (row.sprint_id as string | null) ?? null,
            },
            combinedFilters,
          );
        });
      }
      return { items, reason: payload.reason ?? null };
    } catch (edgeError) {
      console.error('searchTasksServer: task-search edge error', edgeError);
      return { items: [], reason: 'edge_error' };
    }
  };

  if (req.mode === 'lexical') {
    const lexical = await runLexical();
    if (!lexical.ok) return { ok: false, status: 500, error: 'database_error' };
    return { ok: true, items: lexical.items, reason: null, include_reason: false, warnings: [] };
  }

  if (req.mode === 'semantic') {
    const semantic = await runSemantic(req.semanticTimeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS);
    return {
      ok: true,
      items: semantic.items,
      reason: semantic.reason,
      include_reason: Boolean(effectiveQuery),
      warnings: [],
    };
  }

  // mode = 'both': лексика и семантика параллельно, слияние через RRF.
  const semanticEligible = shouldRunSemantic(effectiveQuery);
  const timeoutMs = req.semanticTimeoutMs ?? TOOL_SEMANTIC_TIMEOUT_MS;
  const [lexical, semantic] = await Promise.all([
    runLexical(),
    semanticEligible
      ? runSemantic(timeoutMs)
      : Promise.resolve({ items: [] as Array<Record<string, unknown>>, reason: null }),
  ]);
  if (!lexical.ok) return { ok: false, status: 500, error: 'database_error' };
  const warnings: string[] = [];
  let items: Array<Record<string, unknown>> = lexical.items;
  if (semanticEligible) {
    if (semantic.items.length > 0) {
      items = mergeSearchResults(lexical.items as never, semantic.items as never) as unknown as Array<
        Record<string, unknown>
      >;
    }
    if (
      semantic.reason &&
      !['gated', 'no_key', 'no_config'].includes(semantic.reason)
    ) {
      warnings.push('semantic_unavailable');
    }
  }
  return { ok: true, items, reason: semantic.reason, include_reason: true, warnings };
}
