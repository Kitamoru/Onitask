'use server';

/**
 * POST /api/search — поиск по задачам (ONIT-105).
 *
 * mode = 'lexical'  — синхронно, RPC `search_tasks_lexical` (номер/UUID + trgm + FTS);
 * mode = 'semantic' — отдельный запрос в Edge-функцию `task-search` (e5-large,
 *                     префикс `query: `). Лексика не ждёт семантику: клиент
 *                     запускает оба запроса независимо и сливает через RRF.
 *
 * scope = 'workspace' (Flow Board) | 'all' («Стол») — как у виджета «Требует внимания».
 * workspace_id из тела не доверяем: членство проверяется по workers, чужой id → 403.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../lib/supabase';
import { authenticateRequest } from '../../../../lib/api-auth';
import {
  hasActiveFilters,
  matchesTaskFilters,
  mergeTaskFilters,
  parseTaskFilters,
} from '../../../../lib/taskFilters';
import { parseSearchQuery } from '../../../../lib/searchQuery';

const MAX_QUERY_CHARS = 200;
const DEFAULT_LIMIT = 20;
const SEMANTIC_TIMEOUT_MS = 15_000;

function mapLexicalRow(row: Record<string, unknown>, prefixByWorkspace: Map<string, string>) {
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

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const initData = body.init_data as string | undefined;
    const scope = body.scope as string | undefined;
    const mode = body.mode as string | undefined;
    const requestedWorkspaceId = body.workspace_id as string | undefined;
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const limit = typeof body.limit === 'number' ? body.limit : DEFAULT_LIMIT;

    const auth = await authenticateRequest(initData);
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }
    if (scope !== 'workspace' && scope !== 'all') {
      return NextResponse.json({ error: 'invalid_scope' }, { status: 400 });
    }
    if (mode !== 'lexical' && mode !== 'semantic') {
      return NextResponse.json({ error: 'invalid_mode' }, { status: 400 });
    }

    // Фильтры (190): можно искать без текста, если передан хотя бы один фильтр.
    const parsedFilters = parseTaskFilters(body.filters);
    if (!parsedFilters.ok) {
      return NextResponse.json({ error: 'invalid_filters' }, { status: 400 });
    }
    const filters = parsedFilters.filters;
    const filtersActive = parsedFilters.active;

    if (!query && !filtersActive) {
      return NextResponse.json({ error: 'empty_query' }, { status: 400 });
    }
    if (query.length > MAX_QUERY_CHARS) {
      return NextResponse.json({ error: 'query_too_long' }, { status: 400 });
    }

    const supabase = createServerClient();
    const anySupabase = supabase as any;
    const profileId = auth.profileId!;

    const { data: userWorkers, error: userWorkersError } = await supabase
      .from('workers')
      .select('workspace_id')
      .eq('source_id', profileId)
      .eq('is_active', true);
    if (userWorkersError) {
      console.error('search: workers query error', userWorkersError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }

    const memberWorkspaceIds = (userWorkers || [])
      .map((w: { workspace_id: string | null }) => w.workspace_id)
      .filter((id: string | null | undefined): id is string => Boolean(id));

    let workspaceIds = memberWorkspaceIds;
    if (scope === 'workspace') {
      if (!requestedWorkspaceId) {
        return NextResponse.json({ error: 'workspace_id_required' }, { status: 400 });
      }
      if (!memberWorkspaceIds.includes(requestedWorkspaceId)) {
        return NextResponse.json({ error: 'not_a_member' }, { status: 403 });
      }
      workspaceIds = [requestedWorkspaceId];
    }

    if (workspaceIds.length === 0) {
      return NextResponse.json({ success: true, data: { items: [] } });
    }

    // Префикс доски («ALP-41») — из workspaces.task_prefix: без него номер
    // задачи в выдаче неоднозначен, когда в поиске несколько досок.
    const { data: workspaceRows, error: workspaceError } = await supabase
      .from('workspaces')
      .select('id, task_prefix')
      .in('id', workspaceIds);
    if (workspaceError) {
      console.error('search: workspaces query error', workspaceError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
    const prefixByWorkspace = new Map<string, string>(
      (workspaceRows || []).map((row: { id: string; task_prefix: string | null }) => [
        row.id,
        row.task_prefix ?? 'TASK',
      ]),
    );

    // 192: разбираем естественно-языковые интенты запроса: имена коллег и
    // «мои/меня» → involved_worker_ids, «просроченные»/статусы/#теги → фильтры.
    const { data: workerDirectoryRows, error: workerDirectoryError } = await supabase
      .from('workers')
      .select('id, display_name, source_id')
      .in('workspace_id', workspaceIds)
      .eq('type', 'human')
      .eq('is_active', true);
    if (workerDirectoryError) {
      console.error('search: worker directory query error', workerDirectoryError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
    const parsedQuery = parseSearchQuery(query, {
      workers: (workerDirectoryRows || [])
        .map((row) => row as { id?: unknown; display_name?: unknown; source_id?: unknown })
        .filter((row) => typeof row.id === 'string' && typeof row.display_name === 'string')
        .map((row) => ({
          id: row.id as string,
          displayName: row.display_name as string,
          sourceId: typeof row.source_id === 'string' ? row.source_id : null,
        })),
      currentProfileId: profileId,
      currentAliases:
        typeof auth.displayName === 'string' && auth.displayName ? [auth.displayName] : [],
    });
    const effectiveQuery = parsedQuery.textQuery;
    const combinedFilters = mergeTaskFilters(filters, parsedQuery.filters);
    const combinedActive = hasActiveFilters(combinedFilters);
    if (!effectiveQuery && !combinedActive) {
      return NextResponse.json({ error: 'empty_query' }, { status: 400 });
    }

    if (mode === 'lexical') {
      const { data, error } = await anySupabase.rpc('search_tasks_lexical', {
        p_workspace_ids: workspaceIds,
        p_query: effectiveQuery,
        p_limit: limit,
        p_filters: combinedFilters,
      });
      if (error) {
        console.error('search: lexical rpc error', error);
        return NextResponse.json({ error: 'database_error' }, { status: 500 });
      }
      return NextResponse.json({
        success: true,
        data: { items: (data || []).map((row: Record<string, unknown>) => mapLexicalRow(row, prefixByWorkspace)) },
      });
    }

    // --- Смысловой канал: эмбеддинг считает Edge (A-01), ключ там же ---------
    if (!effectiveQuery) {
      // Текст запроса целиком разобран в интенты — смысловой канал не нужен.
      return NextResponse.json({ success: true, data: { items: [] } });
    }
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceRoleKey) {
      return NextResponse.json({ success: true, data: { items: [], reason: 'no_config' } });
    }

    try {
      const res = await fetch(`${url}/functions/v1/task-search`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: effectiveQuery, workspace_ids: workspaceIds, limit }),
        signal: AbortSignal.timeout(SEMANTIC_TIMEOUT_MS),
      });
      if (!res.ok) {
        // Лексика уже показана — смысл деградирует в пустой список, а не в 500.
        return NextResponse.json({
          success: true,
          data: { items: [], reason: `edge_${res.status}` },
        });
      }
      const payload = (await res.json()) as { items?: unknown; reason?: string };
      let items: Array<Record<string, unknown>> = Array.isArray(payload.items)
        ? (payload.items as Array<Record<string, unknown>>).map((item) => ({
            ...item,
            prefix:
              prefixByWorkspace.get(String(item.workspace_id)) ?? null,
          }))
        : [];

      // Edge-поиск не знает о фильтрах — применяем их к его кандидатам по
      // реальным строкам tasks (та же семантика, что в SQL 190).
      if (combinedActive && items.length > 0) {
        const ids = items.map((item) => String(item.id ?? '')).filter(Boolean);
        const { data: taskRows, error: filterRowsError } = await supabase
          .from('tasks')
          .select('id, assigned_to, created_by, reviewer_id, handoff_to, "column", priority, tags, deadline, sprint_id')
          .in('id', ids);
        if (filterRowsError) {
          console.error('search: semantic filter query error', filterRowsError);
          return NextResponse.json({
            success: true,
            data: { items: [], reason: 'filter_error' },
          });
        }
        const byId = new Map<string, Record<string, unknown>>(
          (taskRows || []).map((row) => {
            const r = row as Record<string, unknown>;
            return [String(r.id), r] as [string, Record<string, unknown>];
          }),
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

      return NextResponse.json({
        success: true,
        data: {
          items,
          reason: payload.reason ?? null,
        },
      });
    } catch (edgeError) {
      console.error('search: task-search edge error', edgeError);
      return NextResponse.json({ success: true, data: { items: [], reason: 'edge_error' } });
    }
  } catch (err) {
    console.error('search: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
