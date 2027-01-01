'use server';

/**
 * POST /api/search — поиск по задачам (ONIT-105).
 *
 * mode = 'lexical'  — синхронно, RPC `search_tasks_lexical` (номер/UUID + trgm + FTS);
 * mode = 'semantic' — отдельный запрос в Edge-функцию `task-search` (e5-large,
 *                     префикс `query: `). Лексика не ждёт семантику: клиент
 *                     запускает оба запроса независимо и сливает через RRF.
 *
 * Ядро поиска вынесено в src/lib/server/search/tasksSearch.ts и переиспользуется
 * доменным тулом search_workspace (лексика + семантика + RRF без дублирования).
 *
 * scope = 'workspace' (Flow Board) | 'all' («Стол») — как у виджета «Требует внимания».
 * workspace_id из тела не доверяем: членство проверяется по workers, чужой id → 403.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../lib/supabase';
import { authenticateRequest } from '../../../../lib/api-auth';
import {
  prevalidateTaskSearch,
  searchTasksServer,
} from '@/lib/server/search/tasksSearch';

const DEFAULT_LIMIT = 20;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const initData = body.init_data as string | undefined;
    const scope = body.scope as string | undefined;
    const mode = body.mode as string | undefined;
    const requestedWorkspaceId = body.workspace_id as string | undefined;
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

    // Ранняя проверка фильтров/запроса до похода в БД (как раньше).
    const pre = prevalidateTaskSearch(body.query, body.filters);
    if (!pre.ok) {
      return NextResponse.json({ error: pre.error }, { status: pre.status });
    }

    const supabase = createServerClient();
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

    const result = await searchTasksServer({
      supabase: supabase as never,
      workspaceIds,
      query: pre.query,
      mode: mode as 'lexical' | 'semantic',
      limit,
      filters: body.filters,
      profileId,
      displayName: typeof auth.displayName === 'string' && auth.displayName ? auth.displayName : null,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    if (mode === 'lexical') {
      return NextResponse.json({ success: true, data: { items: result.items } });
    }
    const data: Record<string, unknown> = { items: result.items };
    if (result.include_reason) data.reason = result.reason;
    return NextResponse.json({ success: true, data });
  } catch (err) {
    console.error('search: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
