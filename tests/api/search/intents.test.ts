// 192: /api/search — естественно-языковые интенты в запросе.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({ authenticateRequest: mockAuthenticateRequest }));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { POST } from '@/app/api/search/route';

const fetchMock = vi.fn();

function makeClient() {
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const workerRows = [
    { id: 'w-self', display_name: 'kitamoru', source_id: 'profile-1' },
    { id: 'w-petya', display_name: 'Петя', source_id: 'profile-2' },
  ];
  const from = vi.fn((table: string) => {
    if (table === 'workers') {
      let cols = '';
      const chain: Record<string, unknown> = {};
      chain.select = (c: string) => {
        cols = c;
        return chain;
      };
      chain.eq = () => chain;
      chain.in = () => chain;
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(
          resolve({
            data: cols === 'workspace_id' ? [{ workspace_id: 'ws-1' }] : workerRows,
            error: null,
          }),
        );
      return chain;
    }
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.in = () => chain;
    chain.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(
        resolve(
          table === 'workspaces'
            ? { data: [{ id: 'ws-1', task_prefix: 'TST' }], error: null }
            : { data: [], error: null },
        ),
      );
    return chain;
  });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    return {
      data: [
        {
          id: 'task-1',
          workspace_id: 'ws-1',
          title: 'Задача',
          task_number: 1,
          column_name: 'in_progress',
          priority: 'high',
          channel: 'filter',
          score: 0,
        },
      ],
      error: null,
    };
  });
  return { client: { from, rpc }, rpcCalls };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

function body(query: string, over: Record<string, unknown> = {}) {
  return {
    init_data: 'x',
    scope: 'workspace',
    workspace_id: 'ws-1',
    mode: 'lexical',
    query,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role';
  mockAuthenticateRequest.mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
    displayName: 'kitamoru',
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/search — интенты запроса (192)', () => {
  it('«kitamoru» → involved_worker_ids, пустой текст', async () => {
    const { client, rpcCalls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const res = await POST(request(body('kitamoru')));

    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].args).toEqual({
      p_workspace_ids: ['ws-1'],
      p_query: '',
      p_limit: 20,
      p_filters: { involved_worker_ids: ['w-self'] },
    });
  });

  it('«просроченные задачи Пети» → overdue + involved_worker_ids Пети', async () => {
    const { client, rpcCalls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const res = await POST(request(body('просроченные задачи Пети')));

    expect(res.status).toBe(200);
    expect(rpcCalls[0].args.p_query).toBe('');
    expect(rpcCalls[0].args.p_filters).toEqual({
      involved_worker_ids: ['w-petya'],
      deadline_state: 'overdue',
    });
  });

  it('«мои задачи» → involved_worker_ids текущего пользователя', async () => {
    const { client, rpcCalls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    await POST(request(body('мои задачи')));

    expect(rpcCalls[0].args.p_filters).toEqual({ involved_worker_ids: ['w-self'] });
    expect(rpcCalls[0].args.p_query).toBe('');
  });

  it('«отчёт kitamoru» → текст «отчёт» + фильтр по человеку', async () => {
    const { client, rpcCalls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    await POST(request(body('отчёт kitamoru')));

    expect(rpcCalls[0].args.p_query).toBe('отчёт');
    expect(rpcCalls[0].args.p_filters).toEqual({ involved_worker_ids: ['w-self'] });
  });

  it('семантический режим по «kitamoru» не зовёт Edge (текст разобран в интенты)', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const res = await POST(request(body('kitamoru', { mode: 'semantic' })));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, data: { items: [] } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
