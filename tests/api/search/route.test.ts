import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({ authenticateRequest: mockAuthenticateRequest }));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { POST } from '@/app/api/search/route';

const fetchMock = vi.fn();

/**
 * Заглушка клиента: роут зовёт только `from('workers').select().eq().eq()`
 * (thenable-цепочка) и `rpc(...)`. Аргументы RPC пишутся в `rpcCalls` — тест
 * проверяет реальный вызов, а не наличие имени функции в тексте.
 */
function makeClient(options: {
  workers?: Array<{ workspace_id: string | null }>;
  workersError?: unknown;
  /** Доски с префиксами — из них роут собирает «ALP-41». */
  workspaces?: Array<{ id: string; task_prefix: string | null }>;
  workspacesError?: unknown;
  rpcData?: unknown;
  rpcError?: unknown;
} = {}) {
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];

  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve(
        resolve(
          table === 'workspaces'
            ? {
                data: options.workspaces ?? [
                  { id: 'ws-1', task_prefix: 'ALP' },
                  { id: 'ws-2', task_prefix: 'BET' },
                ],
                error: options.workspacesError ?? null,
              }
            : {
                data: options.workers ?? [{ workspace_id: 'ws-1' }],
                error: options.workersError ?? null,
              },
        ),
      );
    return chain;
  });

  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    return { data: options.rpcData ?? [], error: options.rpcError ?? null };
  });

  return { client: { from, rpc }, rpcCalls };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

const LEXICAL_BODY = {
  init_data: 'x',
  scope: 'all',
  mode: 'lexical',
  query: 'поиск задач',
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  // Роут читает конфиг Edge-вызова из окружения — в тесте он не задан.
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role';
  mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/search — авторизация и валидация', () => {
  it('401 без авторизации, к базе не ходим', async () => {
    mockAuthenticateRequest.mockResolvedValue({
      authenticated: false,
      error: 'invalid_init_data',
      status: 401,
    });
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(LEXICAL_BODY));

    expect(response.status).toBe(401);
    expect(client.from).not.toHaveBeenCalled();
  });

  it('400 invalid_scope', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...LEXICAL_BODY, scope: 'everything' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_scope' });
  });

  it('400 invalid_mode', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...LEXICAL_BODY, mode: 'vector' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_mode' });
  });

  it('400 empty_query — пробелы не считаются запросом', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...LEXICAL_BODY, query: '   ' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'empty_query' });
  });

  it('403 not_a_member — чужой workspace, RPC не вызывается', async () => {
    const { client, rpcCalls } = makeClient({ workers: [{ workspace_id: 'ws-1' }] });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(
      request({ ...LEXICAL_BODY, scope: 'workspace', workspace_id: 'ws-other' }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'not_a_member' });
    expect(rpcCalls).toEqual([]);
  });

  it('400 workspace_id_required при scope=workspace без доски', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...LEXICAL_BODY, scope: 'workspace' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'workspace_id_required' });
  });
});

describe('POST /api/search — лексика', () => {
  it('зовёт RPC со своими досками и маппит строки', async () => {
    const { client, rpcCalls } = makeClient({
      workers: [{ workspace_id: 'ws-1' }, { workspace_id: 'ws-2' }],
      rpcData: [
        {
          id: 'task-1',
          workspace_id: 'ws-2',
          title: 'Поиск по задачам',
          task_number: 105,
          column_name: 'backlog',
          priority: 'high',
          channel: 'exact',
          score: 1,
        },
      ],
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(LEXICAL_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        items: [
          {
            id: 'task-1',
            workspace_id: 'ws-2',
            title: 'Поиск по задачам',
            task_number: 105,
            column: 'backlog',
            priority: 'high',
            channel: 'exact',
            prefix: 'BET',
          },
        ],
      },
    });
    expect(rpcCalls).toEqual([
      {
        fn: 'search_tasks_lexical',
        args: {
          p_workspace_ids: ['ws-1', 'ws-2'],
          p_query: 'поиск задач',
          p_limit: 20,
          p_filters: {},
        },
      },
    ]);
  });

  it('scope=workspace сужает выдачу до одной доски', async () => {
    const { client, rpcCalls } = makeClient({
      workers: [{ workspace_id: 'ws-1' }, { workspace_id: 'ws-2' }],
    });
    mockCreateServerClient.mockReturnValue(client);

    await POST(request({ ...LEXICAL_BODY, scope: 'workspace', workspace_id: 'ws-2' }));

    expect(rpcCalls[0].args.p_workspace_ids).toEqual(['ws-2']);
  });

  it('500 — ошибка RPC не выдаётся за пустой результат', async () => {
    const { client } = makeClient({ rpcError: { message: 'boom' } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(LEXICAL_BODY));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'database_error' });
  });

  it('нет досок — пустая выдача без похода в RPC', async () => {
    const { client, rpcCalls } = makeClient({ workers: [] });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(LEXICAL_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, data: { items: [] } });
    expect(rpcCalls).toEqual([]);
  });
});

describe('POST /api/search — смысл', () => {
  const SEMANTIC_BODY = { ...LEXICAL_BODY, mode: 'semantic' };

  it('зовёт Edge-функцию и отдаёт её items', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ items: [{ id: 'task-9', similarity: 0.84 }] }),
    });

    const response = await POST(request(SEMANTIC_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { items: [{ id: 'task-9', similarity: 0.84, prefix: null }], reason: null },
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/functions/v1/task-search');
    expect(JSON.parse(String(init.body))).toMatchObject({
      query: 'поиск задач',
      workspace_ids: ['ws-1'],
      limit: 20,
    });
  });

  it('сбой Edge не роняет выдачу: лексика уже показана', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);
    fetchMock.mockRejectedValue(new Error('network'));

    const response = await POST(request(SEMANTIC_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { items: [], reason: 'edge_error' },
    });
  });

  it('не-200 от Edge деградирует в пустой список', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

    const response = await POST(request(SEMANTIC_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { items: [], reason: 'edge_500' },
    });
  });
});
