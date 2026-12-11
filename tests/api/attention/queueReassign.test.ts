import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockExtractInitData = vi.hoisted(() => vi.fn());
const mockIsWorkspaceMember = vi.hoisted(() => vi.fn());
const mockGetTaskWritePermission = vi.hoisted(() => vi.fn());
const mockGetActiveWorkerInWorkspace = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({
  authenticateRequest: mockAuthenticateRequest,
  extractInitData: mockExtractInitData,
  isWorkspaceMember: mockIsWorkspaceMember,
  getTaskWritePermission: mockGetTaskWritePermission,
  getActiveWorkerInWorkspace: mockGetActiveWorkerInWorkspace,
}));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { POST } from '@/app/api/attention/queue/action/route';

interface Result {
  data?: unknown;
  error?: unknown;
}

/**
 * Заглушка под переназначение: список задач отдаётся через `then` (маршрут
 * делает `await ...select().eq().is()`), одиночные строки — через maybeSingle,
 * массовый UPDATE — через `update().in()`. Всё записанное попадает в `calls`.
 */
function makeClient(options: {
  overload?: Result;
  target?: Result;
  assignedList?: Array<{ id: string }>;
  reviewList?: Array<{ id: string }>;
  updateError?: unknown;
  upsertError?: unknown;
} = {}) {
  const calls: {
    eq: Array<[string, unknown]>;
    in: Array<[string, unknown]>;
    updates: Array<Record<string, unknown>>;
    upsert: { payload: Record<string, unknown>; options: Record<string, unknown> } | null;
  } = { eq: [], in: [], updates: [], upsert: null };

  const from = vi.fn((table: string) => {
    if (table === 'attention_item_state') {
      return {
        upsert: vi.fn(async (payload: Record<string, unknown>, opts: Record<string, unknown>) => {
          calls.upsert = { payload, options: opts };
          return { error: options.upsertError ?? null };
        }),
      };
    }

    const eqColumns: string[] = [];
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      eqColumns.push(column);
      calls.eq.push([column, value]);
      return chain;
    });
    chain.is = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => {
      if (table === 'overloaded_workers') {
        return options.overload ?? { data: { id: 'worker-src' }, error: null };
      }
      if (table === 'workers') {
        return (
          options.target ?? {
            data: { id: 'worker-target', workspace_id: 'ws-1', type: 'human', is_active: true },
            error: null,
          }
        );
      }
      return { data: null, error: null };
    });
    chain.update = vi.fn((payload: Record<string, unknown>) => {
      calls.updates.push(payload);
      return chain;
    });
    chain.in = vi.fn((column: string, value: unknown) => {
      calls.in.push([column, value]);
      return {
        then: (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(options.updateError ? { error: options.updateError } : { error: null }).then(
            resolve,
            reject,
          ),
      };
    });
    chain.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) => {
      if (table !== 'tasks') return Promise.resolve({ data: [], error: null }).then(resolve, reject);
      const isReview = eqColumns.includes('reviewer_id');
      const fallback = isReview ? [{ id: 'task-r1' }] : [{ id: 'task-a1' }, { id: 'task-a2' }];
      const data = (isReview ? options.reviewList : options.assignedList) ?? fallback;
      return Promise.resolve({ data, error: null }).then(resolve, reject);
    };
    return chain;
  });

  return { client: { from }, calls };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

const BODY = {
  init_data: 'x',
  workspace_id: 'ws-1',
  kind: 'overload',
  ref_id: 'worker-src',
  action: 'reassign',
  target_worker_id: 'worker-target',
};

describe('POST /api/attention/queue/action — overload · reassign', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExtractInitData.mockResolvedValue('init-data');
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
    mockIsWorkspaceMember.mockResolvedValue(true);
    mockGetActiveWorkerInWorkspace.mockResolvedValue({ id: 'worker-actor', role: 'owner' });
  });

  it('400 target_required — получатель не передан', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const { target_worker_id: _omitted, ...body } = BODY;
    const response = await POST(request(body));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'target_required' });
  });

  it('409 item_not_current — участник уже не перегружен', async () => {
    const { client, calls } = makeClient({ overload: { data: null, error: null } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'item_not_current' });
    expect(calls.updates).toEqual([]);
  });

  it('403 — переназначать чужие задачи может только owner/admin', async () => {
    mockGetActiveWorkerInWorkspace.mockResolvedValue({ id: 'worker-actor', role: 'member' });
    const { client, calls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(403);
    expect(calls.updates).toEqual([]);
    expect(calls.upsert).toBeNull();
  });

  it('400 target_is_source — нельзя передать самому себе', async () => {
    const { client, calls } = makeClient({
      target: {
        data: { id: 'worker-src', workspace_id: 'ws-1', type: 'human', is_active: true },
        error: null,
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...BODY, target_worker_id: 'worker-src' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'target_is_source' });
    expect(calls.updates).toEqual([]);
  });

  it('400 target_not_human — агенту передавать нельзя', async () => {
    const { client, calls } = makeClient({
      target: {
        data: { id: 'worker-target', workspace_id: 'ws-1', type: 'agent', is_active: true },
        error: null,
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'target_not_human' });
    expect(calls.updates).toEqual([]);
  });

  it('409 nothing_to_reassign — перегрузка есть, а передавать нечего', async () => {
    const { client, calls } = makeClient({ assignedList: [], reviewList: [] });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'nothing_to_reassign' });
    expect(calls.updates).toEqual([]);
    expect(calls.upsert).toBeNull();
  });

  it('передаёт задачи и ревью получателю и закрывает пункт', async () => {
    const { client, calls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        kind: 'overload',
        action: 'reassign',
        ref_id: 'worker-src',
        target_worker_id: 'worker-target',
        reassigned: { assigned: 2, review: 1 },
      },
    });

    // Передаём и назначенные задачи, и те, где участник был ревьюером.
    expect(calls.updates).toEqual([
      { assigned_to: 'worker-target' },
      { reviewer_id: 'worker-target' },
    ]);
    expect(calls.in).toEqual([
      ['id', ['task-a1', 'task-a2']],
      ['id', ['task-r1']],
    ]);
    // Подзадачи в нагрузку не входят — фильтр обязателен.
    expect(calls.eq).toContainEqual(['assigned_to', 'worker-src']);
    expect(calls.eq).toContainEqual(['reviewer_id', 'worker-src']);

    expect(calls.upsert?.payload).toMatchObject({
      workspace_id: 'ws-1',
      item_kind: 'overload',
      item_ref: 'worker-src',
      processed_by: 'worker-actor',
    });
    expect(calls.upsert?.payload.processed_at).toBeTruthy();
    expect(calls.upsert?.options).toEqual({ onConflict: 'workspace_id,item_kind,item_ref' });
  });

  it('500 — сбой передачи не закрывает пункт', async () => {
    const { client, calls } = makeClient({ updateError: { message: 'boom' } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'database_error' });
    expect(calls.upsert).toBeNull();
  });
});

