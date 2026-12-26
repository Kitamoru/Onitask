// 190: /api/search — фильтры без текста, RPC p_filters и фильтрация семантики.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({ authenticateRequest: mockAuthenticateRequest }));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { POST } from '@/app/api/search/route';

const USER = '11111111-1111-4111-8111-111111111111';
const fetchMock = vi.fn();

function makeClient(opts: {
  rpcData?: unknown;
  rpcError?: unknown;
  taskRows?: Array<Record<string, unknown>>;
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
            ? { data: [{ id: 'ws-1', task_prefix: 'ALP' }], error: null }
            : table === 'tasks'
              ? { data: opts.taskRows ?? [], error: null }
              : { data: [{ workspace_id: 'ws-1' }], error: null },
        ),
      );
    return chain;
  });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    return { data: opts.rpcData ?? [], error: null };
  });
  return { client: { from, rpc }, rpcCalls };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

const FILTER_ONLY = {
  init_data: 'x',
  scope: 'workspace',
  workspace_id: 'ws-1',
  mode: 'lexical',
  query: '',
  filters: { assignee_ids: [USER], deadline_state: 'overdue', tags: ['срочно'] },
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role';
  mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/search — фильтры (190)', () => {
  it('пустой query с фильтрами допустим и уходит в RPC p_filters', async () => {
    const { client, rpcCalls } = makeClient({ rpcData: [] });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(FILTER_ONLY));

    expect(response.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].args).toEqual({
      p_workspace_ids: ['ws-1'],
      p_query: '',
      p_limit: 20,
      p_filters: {
        assignee_ids: [USER],
        deadline_state: 'overdue',
        tags: ['срочно'],
      },
    });
  });

  it('битые фильтры → 400 invalid_filters, RPC не вызывается', async () => {
    const { client, rpcCalls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(
      request({ ...FILTER_ONLY, filters: { deadline_state: 'nope' } }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_filters' });
    expect(rpcCalls).toEqual([]);
  });

  it('пустой query без фильтров по-прежнему 400 empty_query', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);
    const response = await POST(request({ ...FILTER_ONLY, filters: undefined }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'empty_query' });
  });

  it('семантическая выдача фильтруется по реальным строкам tasks', async () => {
    const { client } = makeClient({
      taskRows: [
        {
          id: 'task-match',
          assigned_to: USER,
          column: 'in_progress',
          priority: 'high',
          tags: ['срочно'],
          deadline: '2020-01-01T00:00:00Z',
          sprint_id: null,
        },
        {
          id: 'task-done',
          assigned_to: USER,
          column: 'done',
          priority: 'high',
          tags: ['срочно'],
          deadline: '2020-01-01T00:00:00Z',
          sprint_id: null,
        },
      ],
    });
    mockCreateServerClient.mockReturnValue(client);
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          { id: 'task-match', similarity: 0.9 },
          { id: 'task-done', similarity: 0.8 },
        ],
      }),
    });

    const response = await POST(
      request({
        ...FILTER_ONLY,
        mode: 'semantic',
        query: 'просроченные задачи',
      }),
    );

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data.items.map((i: { id: string }) => i.id)).toEqual(['task-match']);
  });

  it('семантический режим с пустым query не зовёт Edge и возвращает пусто', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...FILTER_ONLY, mode: 'semantic' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, data: { items: [] } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
