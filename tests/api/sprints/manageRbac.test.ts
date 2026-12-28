import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
  createServerClient: vi.fn(),
}));

vi.mock('@core/api-auth', () => ({
  authenticateRequest: mocks.authenticateRequest,
  extractInitData: mocks.extractInitData,
  isWorkspaceMember: mocks.isWorkspaceMember,
  getActiveWorkerInWorkspace: mocks.getActiveWorkerInWorkspace,
}));
vi.mock('@core/supabase', () => ({ createServerClient: mocks.createServerClient }));

import { DELETE as deleteSprint, PATCH as patchSprint } from '@/app/api/sprints/[id]/route';
import { PATCH as activateSprint } from '@/app/api/sprints/[id]/activate/route';

function request(body: Record<string, unknown> = {}) {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

const params = { params: Promise.resolve({ id: 'sprint-1' }) };

function auth(role: string | null, member = true) {
  mocks.extractInitData.mockResolvedValue('init-data');
  mocks.authenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
  mocks.isWorkspaceMember.mockResolvedValue(member);
  mocks.getActiveWorkerInWorkspace.mockResolvedValue(
    role === null
      ? null
      : { id: 'worker-1', workspace_id: 'ws-1', source_id: 'profile-1', type: 'human', role },
  );
}

function selectChain(result: unknown) {
  const chain: Record<string, any> = {};
  chain.eq = vi.fn(() => chain);
  chain.maybeSingle = vi.fn(async () => result);
  return chain;
}

function updateChain(result: unknown) {
  const chain: Record<string, any> = {};
  chain.eq = vi.fn(() => chain);
  chain.select = vi.fn(() => chain);
  chain.maybeSingle = vi.fn(async () => result);
  return chain;
}

function makeUpdateClient(updateResult: unknown) {
  const select = selectChain({ data: { id: 'sprint-1', workspace_id: 'ws-1' }, error: null });
  const update = updateChain({ data: updateResult, error: null });
  const table = { select: vi.fn(() => select), update: vi.fn(() => update) };
  const client = {
    from: vi.fn((name: string) => {
      if (name !== 'sprints') throw new Error('unexpected table ' + name);
      return table;
    }),
  };
  mocks.createServerClient.mockReturnValue(client as never);
  return { table, update };
}

function makeDeleteClient() {
  const select = selectChain({ data: { id: 'sprint-1', workspace_id: 'ws-1' }, error: null });
  const deleteChain: Record<string, any> = {};
  deleteChain.eq = vi.fn(() => deleteChain);
  deleteChain.then = (onFulfilled: any, onRejected: any) =>
    Promise.resolve({ error: null }).then(onFulfilled, onRejected);
  const table = { select: vi.fn(() => select), delete: vi.fn(() => deleteChain) };
  const client = {
    from: vi.fn((name: string) => {
      if (name !== 'sprints') throw new Error('unexpected table ' + name);
      return table;
    }),
  };
  mocks.createServerClient.mockReturnValue(client as never);
  return { table, deleteChain };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PATCH /api/sprints/[id] — только owner/admin', () => {
  it('member/viewer/null worker получают 403, update не вызывается', async () => {
    for (const role of [null, 'member', 'viewer']) {
      vi.clearAllMocks();
      auth(role);
      const { table } = makeUpdateClient({ id: 'sprint-1', name: 'Новое имя' });
      const res = await patchSprint(request({ name: 'Новое имя' }), params as never);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toContain('владелец или администратор');
      expect(table.update).not.toHaveBeenCalled();
    }
  });

  it('owner/admin обновляют спринт', async () => {
    for (const role of ['owner', 'admin']) {
      vi.clearAllMocks();
      auth(role);
      const { table, update } = makeUpdateClient({ id: 'sprint-1', name: 'Новое имя' });
      const res = await patchSprint(request({ name: 'Новое имя' }), params as never);
      expect(res.status).toBe(200);
      expect(table.update).toHaveBeenCalledWith({ name: 'Новое имя' });
      expect(update.maybeSingle).toHaveBeenCalled();
    }
  });

  it('не-участник по-прежнему получает 404 без проверки роли', async () => {
    auth('owner', false);
    const { table } = makeUpdateClient({ id: 'sprint-1' });
    const res = await patchSprint(request({ name: 'Новое имя' }), params as never);
    expect(res.status).toBe(404);
    expect(mocks.getActiveWorkerInWorkspace).not.toHaveBeenCalled();
    expect(table.update).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/sprints/[id] — только owner/admin', () => {
  it('member/viewer/null worker получают 403, delete не вызывается', async () => {
    for (const role of [null, 'member', 'viewer']) {
      vi.clearAllMocks();
      auth(role);
      const { table } = makeDeleteClient();
      const res = await deleteSprint(request(), params as never);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toContain('владелец или администратор');
      expect(table.delete).not.toHaveBeenCalled();
    }
  });

  it('owner/admin удаляют спринт', async () => {
    for (const role of ['owner', 'admin']) {
      vi.clearAllMocks();
      auth(role);
      const { table } = makeDeleteClient();
      const res = await deleteSprint(request(), params as never);
      expect(res.status).toBe(200);
      expect(table.delete).toHaveBeenCalledTimes(1);
    }
  });
});

describe('PATCH /api/sprints/[id]/activate — только owner/admin', () => {
  function makeActivateClient() {
    const select = selectChain({
      data: { id: 'sprint-1', status: 'planning', workspace_id: 'ws-1' },
      error: null,
    });
    const update = updateChain({ data: { id: 'sprint-1', status: 'active' }, error: null });
    const table = { select: vi.fn(() => select), update: vi.fn(() => update) };
    const client = {
      from: vi.fn((name: string) => {
        if (name !== 'sprints') throw new Error('unexpected table ' + name);
        return table;
      }),
    };
    mocks.createServerClient.mockReturnValue(client as never);
    return { table, update };
  }

  it('member/viewer/null worker получают 403, статус не меняется', async () => {
    for (const role of [null, 'member', 'viewer']) {
      vi.clearAllMocks();
      auth(role);
      const { table } = makeActivateClient();
      const res = await activateSprint(request(), params as never);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toContain('владелец или администратор');
      expect(table.update).not.toHaveBeenCalled();
    }
  });

  it('owner/admin активируют спринт', async () => {
    for (const role of ['owner', 'admin']) {
      vi.clearAllMocks();
      auth(role);
      const { table, update } = makeActivateClient();
      const res = await activateSprint(request(), params as never);
      expect(res.status).toBe(200);
      expect(table.update).toHaveBeenCalledWith({ status: 'active' });
      expect(update.maybeSingle).toHaveBeenCalled();
    }
  });
});
