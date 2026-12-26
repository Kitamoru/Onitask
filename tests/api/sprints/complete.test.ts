// US-06: POST /api/sprints/[id]/complete — права, валидация и вызов RPC.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
}));
vi.mock('@core/supabase', () => ({
  createServerClient: vi.fn(),
}));

import { POST } from '@/app/api/sprints/[id]/complete/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const TASK_ID = '11111111-1111-4111-8111-111111111111';

let rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
let fromCalled = false;

function makeClient(opts: {
  sprint?: Record<string, unknown> | null;
  rpcError?: unknown;
  rpcData?: unknown;
} = {}) {
  const from = vi.fn(() => {
    fromCalled = true;
    return {
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data:
              opts.sprint === undefined
                ? { id: 'sprint-1', status: 'active', workspace_id: 'ws-1' }
                : opts.sprint,
            error: null,
          }),
        }),
      }),
    };
  });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    return {
      data: opts.rpcData ?? {
        sprint_id: 'sprint-1',
        next_sprint_id: null,
        moved: 1,
        backlogged: 0,
        deleted: 0,
      },
      error: opts.rpcError ?? null,
    };
  });
  return { from, rpc };
}

function mockRequest(body: unknown) {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

function setup(opts: Parameters<typeof makeClient>[0] = {}, role = 'owner') {
  vi.mocked(authenticateRequest).mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
  } as never);
  vi.mocked(extractInitData).mockResolvedValue('init');
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
    id: 'worker-1',
    workspace_id: 'ws-1',
    source_id: 'profile-1',
    type: 'human',
    role,
  } as never);
  vi.mocked(createServerClient).mockReturnValue(makeClient(opts) as never);
}

async function call(body: unknown) {
  return POST(mockRequest(body), {
    params: Promise.resolve({ id: 'sprint-1' }),
  } as never);
}

const VALID_BODY = {
  resolutions: [{ task_id: TASK_ID, action: 'next_sprint' }],
  next_sprint: { name: 'Следующий', start_date: '2027-01-01', end_date: '2027-01-07' },
};

beforeEach(() => {
  vi.clearAllMocks();
  rpcCalls = [];
  fromCalled = false;
});

describe('POST /api/sprints/[id]/complete', () => {
  it('owner: вызывает RPC complete_sprint и возвращает результат', async () => {
    setup();
    const res = await call(VALID_BODY);
    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].fn).toBe('complete_sprint');
    expect(rpcCalls[0].args).toEqual({
      p_sprint_id: 'sprint-1',
      p_resolutions: VALID_BODY.resolutions,
      p_new_sprint: VALID_BODY.next_sprint,
    });
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.result.moved).toBe(1);
  });

  it('member/viewer: 403 и RPC не вызывается (AC-06-3)', async () => {
    for (const role of ['member', 'viewer']) {
      vi.clearAllMocks();
      rpcCalls = [];
      setup({}, role);
      const res = await call(VALID_BODY);
      expect(res.status).toBe(403);
      expect(rpcCalls).toHaveLength(0);
    }
  });

  it('401 без авторизации', async () => {
    vi.mocked(authenticateRequest).mockResolvedValue({
      authenticated: false,
      error: 'invalid_init_data',
      status: 401,
    } as never);
    vi.mocked(extractInitData).mockResolvedValue(undefined);
    const res = await call(VALID_BODY);
    expect(res.status).toBe(401);
    expect(fromCalled).toBe(false);
  });

  it('404 для несуществующего/чужого спринта', async () => {
    setup({ sprint: null });
    const res = await call(VALID_BODY);
    expect(res.status).toBe(404);
    expect(rpcCalls).toHaveLength(0);

    vi.clearAllMocks();
    setup();
    vi.mocked(isWorkspaceMember).mockResolvedValue(false);
    const res2 = await call(VALID_BODY);
    expect(res2.status).toBe(404);
    expect(rpcCalls).toHaveLength(0);
  });

  it('409 для уже завершённого спринта', async () => {
    setup({ sprint: { id: 'sprint-1', status: 'completed', workspace_id: 'ws-1' } });
    const res = await call(VALID_BODY);
    expect(res.status).toBe(409);
    expect(rpcCalls).toHaveLength(0);
  });

  it('400 на невалидное тело — до похода в БД и RPC', async () => {
    setup();
    const res = await call({
      resolutions: [{ task_id: TASK_ID, action: 'next_sprint' }],
    });
    expect(res.status).toBe(400);
    expect(fromCalled).toBe(false);
    expect(rpcCalls).toHaveLength(0);
  });

  it('ошибки RPC маппятся в 400/409/404', async () => {
    setup({ rpcError: { message: 'resolutions_mismatch:missing' } });
    let res = await call(VALID_BODY);
    expect(res.status).toBe(400);

    vi.clearAllMocks();
    setup({ rpcError: { message: 'invalid_status:completed' } });
    res = await call(VALID_BODY);
    expect(res.status).toBe(409);

    vi.clearAllMocks();
    setup({ rpcError: { message: 'sprint_not_found' } });
    res = await call(VALID_BODY);
    expect(res.status).toBe(404);
  });
});
