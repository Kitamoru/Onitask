// ONIT-86: после остановки агента задача помечена dispatch_blocked.
// Явное переназначение на активного агента (смена исполнителя) снимает метку
// в том же PATCH, иначе guard-триггер outbox отбросит запуск. Простое
// редактирование/тот же исполнитель метку не снимают.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
  getTaskWritePermission: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@core/taskEnrichment', () => ({ enrichTaskRow: vi.fn((row: unknown) => row) }));

import { PATCH } from '@/app/api/tasks/[id]/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
  getTaskWritePermission,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const TASK_ID = 'task-1';
const params = { params: Promise.resolve({ id: TASK_ID }) };

function mockRequest(body: Record<string, unknown>): NextRequest {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

function makeClient(opts: {
  task: Record<string, unknown>;
  worker?: Record<string, unknown> | null;
}) {
  const updates: Array<Record<string, unknown>> = [];
  let workerQueries = 0;

  const client = {
    from(table: string) {
      if (table === 'tasks') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: opts.task, error: null }) }),
          }),
          update: (payload: Record<string, unknown>) => {
            updates.push(payload);
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.select = () => ({
              single: async () => ({
                data: { ...opts.task, ...payload, version: Number(opts.task.version ?? 0) + 1 },
                error: null,
              }),
            });
            return chain;
          },
        };
      }
      if (table === 'workers') {
        workerQueries += 1;
        return {
          select: () => {
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.maybeSingle = async () => ({ data: opts.worker ?? null, error: null });
            return chain;
          },
        };
      }
      if (table === 'workspace_settings') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          }),
        };
      }
      throw new Error('unexpected table ' + table);
    },
    channel: () => ({ send: async () => undefined }),
  };

  return { client: client as never, updates, getWorkerQueries: () => workerQueries };
}

const TAG_AGENT = { id: 'agent-1', type: 'agent', is_active: true, workspace_id: 'ws-1' };
const TAG_HUMAN = { id: 'human-1', type: 'human', is_active: true, workspace_id: 'ws-1' };

const baseTask = (over: Record<string, unknown> = {}) => ({
  id: TASK_ID,
  workspace_id: 'ws-1',
  column: 'backlog',
  version: 3,
  created_by: 'worker-me',
  assigned_to: null,
  reviewer_id: null,
  parent_task_id: null,
  metadata: { dispatch_blocked: true, stopped_by_name: 'kitamoru' },
  title: 'Stopped task',
  ...over,
});

describe('PATCH /api/tasks/[id]: переназначение после остановки (dispatch_blocked)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequest).mockResolvedValue({
      authenticated: true,
      profileId: 'profile-1',
    } as never);
    vi.mocked(extractInitData).mockResolvedValue('init-data' as never);
    vi.mocked(isWorkspaceMember).mockResolvedValue(true);
    vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
      id: 'worker-me',
      workspace_id: 'ws-1',
      source_id: 'profile-1',
      type: 'human',
      role: 'owner',
    } as never);
    vi.mocked(getTaskWritePermission).mockResolvedValue({
      canEdit: true,
      canDelete: true,
      canClaim: false,
      isAdmin: true,
      isCreator: true,
      isAssignee: false,
    } as never);
  });

  it('явное назначение агента снимает dispatch_blocked в том же UPDATE', async () => {
    const { client, updates } = makeClient({ task: baseTask(), worker: TAG_AGENT });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ assigned_to: 'agent-1', expected_version: 3 }),
      params,
    );

    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(updates[0].assigned_to).toBe('agent-1');
    const meta = updates[0].metadata as Record<string, unknown>;
    expect(meta).toBeTruthy();
    expect(meta.dispatch_blocked).toBeUndefined();
    expect(meta.stopped_by_name).toBe('kitamoru');
  });

  it('простое редактирование без смены исполнителя метку не снимает', async () => {
    const { client, updates, getWorkerQueries } = makeClient({
      task: baseTask({ assigned_to: 'agent-1' }),
      worker: TAG_AGENT,
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(mockRequest({ title: 'Edited', expected_version: 3 }), params);

    expect(res.status).toBe(200);
    expect(updates[0].metadata).toBeUndefined();
    expect(getWorkerQueries()).toBe(0);
  });

  it('переназначение на того же агента (assigned_to не меняется) метку не снимает', async () => {
    const { client, updates } = makeClient({
      task: baseTask({ assigned_to: 'agent-1' }),
      worker: TAG_AGENT,
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ assigned_to: 'agent-1', title: 'Edited', expected_version: 3 }),
      params,
    );

    expect(res.status).toBe(200);
    expect(updates[0].metadata).toBeUndefined();
  });

  it('переназначение на человека метку не снимает', async () => {
    const { client, updates } = makeClient({ task: baseTask(), worker: TAG_HUMAN });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ assigned_to: 'human-1', expected_version: 3 }),
      params,
    );

    expect(res.status).toBe(200);
    expect(updates[0].assigned_to).toBe('human-1');
    expect(updates[0].metadata).toBeUndefined();
  });
});
