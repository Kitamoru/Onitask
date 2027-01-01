import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  prevalidateTaskSearch,
  searchTasksServer,
} from '../../src/lib/server/search/tasksSearch';

function makeClient(options: {
  workspaces?: Array<{ id: string; task_prefix: string | null }>;
  workersDir?: Array<Record<string, unknown>>;
  tasks?: Array<Record<string, unknown>>;
  rpcData?: unknown[];
  rpcError?: unknown;
  workspacesError?: unknown;
} = {}) {
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const fromCalls: string[] = [];
  const from = vi.fn((table: string) => {
    fromCalls.push(table);
    let inFilter: [string, unknown[]] | null = null;
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.in = vi.fn((column: string, values: unknown[]) => {
      inFilter = [column, values];
      return chain;
    });
    chain.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve(
        resolve(
          table === 'workspaces'
            ? {
                data: options.workspaces ?? [{ id: 'ws-1', task_prefix: 'ONIT' }],
                error: options.workspacesError ?? null,
              }
            : table === 'workers'
              ? { data: options.workersDir ?? [], error: null }
              : {
                  data: (options.tasks ?? []).filter((row) =>
                    !inFilter || inFilter[1].includes(row.id),
                  ),
                  error: null,
                },
        ),
      );
    return chain;
  });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    return { data: options.rpcData ?? [], error: options.rpcError ?? null };
  });
  return { client: { from, rpc }, rpcCalls, fromCalls };
}

const fetchMock = vi.fn();
const ORIGINAL_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const ORIGINAL_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role';
});

afterEach(() => {
  vi.unstubAllGlobals();
});
process.on('exit', () => {
  if (ORIGINAL_URL === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  else process.env.NEXT_PUBLIC_SUPABASE_URL = ORIGINAL_URL;
  if (ORIGINAL_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = ORIGINAL_KEY;
});

describe('tasksSearchServer: prevalidation', () => {
  it('validates filters, empty query and length', () => {
    expect(prevalidateTaskSearch('  ', undefined)).toEqual({
      ok: false,
      status: 400,
      error: 'empty_query',
    });
    expect(prevalidateTaskSearch('x', { columns: ['bad'] })).toEqual({
      ok: false,
      status: 400,
      error: 'invalid_filters',
    });
    expect(prevalidateTaskSearch('x'.repeat(201), undefined)).toEqual({
      ok: false,
      status: 400,
      error: 'query_too_long',
    });
    expect(prevalidateTaskSearch('  принят  ', { columns: ['backlog'] })).toEqual({
      ok: true,
      query: 'принят',
    });
  });
});

describe('tasksSearchServer: lexical', () => {
  it('calls search_tasks_lexical and maps rows with workspace prefix', async () => {
    const { client, rpcCalls } = makeClient({
      rpcData: [
        {
          id: 'task-1',
          workspace_id: 'ws-1',
          title: 'Задача',
          task_number: 5,
          column_name: 'backlog',
          priority: 'high',
          channel: 'exact',
        },
      ],
    });
    const res = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'задача',
      mode: 'lexical',
      limit: 20,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items).toEqual([
      {
        id: 'task-1',
        workspace_id: 'ws-1',
        title: 'Задача',
        task_number: 5,
        column: 'backlog',
        priority: 'high',
        channel: 'exact',
        prefix: 'ONIT',
      },
    ]);
    expect(res.include_reason).toBe(false);
    expect(rpcCalls).toEqual([
      {
        fn: 'search_tasks_lexical',
        args: {
          p_workspace_ids: ['ws-1'],
          p_query: 'задача',
          p_limit: 20,
          p_filters: {},
        },
      },
    ]);
  });

  it('returns database_error on RPC failure and handles empty workspaces', async () => {
    const failing = makeClient({ rpcError: { message: 'boom' } });
    const res = await searchTasksServer({
      supabase: failing.client,
      workspaceIds: ['ws-1'],
      query: 'задача',
      mode: 'lexical',
      limit: 20,
    });
    expect(res).toEqual({ ok: false, status: 500, error: 'database_error' });

    const empty = makeClient();
    const emptyRes = await searchTasksServer({
      supabase: empty.client,
      workspaceIds: [],
      query: 'задача',
      mode: 'lexical',
      limit: 20,
    });
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) expect(emptyRes.items).toEqual([]);
    expect(empty.rpcCalls).toEqual([]);
  });

  it('validates input inside the helper as well', async () => {
    const { client } = makeClient();
    expect(
      await searchTasksServer({
        supabase: client,
        workspaceIds: ['ws-1'],
        query: '',
        mode: 'lexical',
        limit: 20,
      }),
    ).toEqual({ ok: false, status: 400, error: 'empty_query' });
  });
});

describe('tasksSearchServer: semantic and both', () => {
  it('merges lexical and semantic channels with RRF (dedupe + weighted score)', async () => {
    const { client } = makeClient({
      rpcData: [
        { id: 'a', workspace_id: 'ws-1', title: 'A', task_number: 1, column_name: 'backlog', priority: 'high', channel: 'exact' },
        { id: 'b', workspace_id: 'ws-1', title: 'B', task_number: 2, column_name: 'backlog', priority: null, channel: 'trgm' },
      ],
    });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          { id: 'a', workspace_id: 'ws-1', title: 'A', task_number: 1, column: 'backlog', priority: 'high', similarity: 0.9 },
          { id: 'c', workspace_id: 'ws-1', title: 'C', task_number: 3, column: 'backlog', priority: null, similarity: 0.85 },
        ],
      }),
    });
    const res = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'задача про релиз',
      mode: 'both',
      limit: 10,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    const first = res.items[0] as Record<string, unknown>;
    expect(first).toMatchObject({ id: 'a', prefix: 'ONIT', source: 'exact' });
    expect(typeof first.score).toBe('number');
    expect(res.warnings).toEqual([]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/functions/v1/task-search');
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      query: 'задача про релиз',
      workspace_ids: ['ws-1'],
      limit: 10,
    });
  });

  it('skips semantic for short and exact queries', async () => {
    const { client } = makeClient({
      rpcData: [{ id: 'a', workspace_id: 'ws-1', title: 'A', task_number: 41, column_name: 'backlog', priority: null, channel: 'exact' }],
    });
    const short = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'ab',
      mode: 'both',
      limit: 10,
    });
    expect(short.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const exact = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'ONIT-41',
      mode: 'both',
      limit: 10,
    });
    expect(exact.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('degrades to lexical with semantic_unavailable on Edge failure', async () => {
    const { client } = makeClient({
      rpcData: [{ id: 'a', workspace_id: 'ws-1', title: 'A', task_number: 1, column_name: 'backlog', priority: null, channel: 'trgm' }],
    });
    fetchMock.mockRejectedValue(new Error('network'));
    const both = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'задача про релиз',
      mode: 'both',
      limit: 10,
    });
    expect(both.ok).toBe(true);
    if (both.ok) {
      expect(both.items.map((item) => item.id)).toEqual(['a']);
      expect(both.reason).toBe('edge_error');
      expect(both.warnings).toContain('semantic_unavailable');
    }
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    const semantic = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'задача про релиз',
      mode: 'semantic',
      limit: 10,
    });
    expect(semantic.ok && semantic.items).toEqual([]);
    expect(semantic.ok && semantic.reason).toBe('edge_500');
  });

  it('does not warn when semantic is gated by INV-15', async () => {
    const { client } = makeClient({
      rpcData: [{ id: 'a', workspace_id: 'ws-1', title: 'A', task_number: 1, column_name: 'backlog', priority: null, channel: 'trgm' }],
    });
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ items: [], reason: 'gated' }) });
    const res = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'задача про релиз',
      mode: 'both',
      limit: 10,
    });
    expect(res.ok && res.warnings).toEqual([]);
    expect(res.ok && res.reason).toBe('gated');
  });

  it('applies task filters to semantic candidates', async () => {
    const { client, fromCalls } = makeClient({
      rpcData: [],
      tasks: [
        { id: 's1', assigned_to: null, created_by: null, reviewer_id: null, handoff_to: null, column: 'backlog', priority: null, tags: [], deadline: null, sprint_id: null },
        { id: 's2', assigned_to: null, created_by: null, reviewer_id: null, handoff_to: null, column: 'done', priority: null, tags: [], deadline: null, sprint_id: null },
      ],
    });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          { id: 's1', workspace_id: 'ws-1', title: 'S1', task_number: 1, column: 'backlog', priority: null },
          { id: 's2', workspace_id: 'ws-1', title: 'S2', task_number: 2, column: 'done', priority: null },
        ],
      }),
    });
    const res = await searchTasksServer({
      supabase: client,
      workspaceIds: ['ws-1'],
      query: 'задача про релиз',
      mode: 'both',
      limit: 10,
      filters: { columns: ['backlog'] },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.items.map((item) => item.id)).toEqual(['s1']);
      expect(res.items[0]).toMatchObject({ prefix: 'ONIT' });
    }
    expect(fromCalls).toContain('tasks');
  });
});
