// ONIT-86: POST /api/tasks/[id]/stop-agent — остановка агента из TWA.
// Проверяем реальный route handler с подставным Supabase:
//   - успешный вызов ops_cancel и возврат обновлённой задачи;
//   - fallback на открытый execution, если active_claim_id пуст;
//   - 409 когда задача не выполняется;
//   - идемпотентный ответ для уже отменённого execution;
//   - 403 forbidden от RPC пробрасывается с понятным текстом.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@core/taskEnrichment', () => ({ enrichTaskRow: vi.fn((row: unknown) => row) }));

import { POST } from '@/app/api/tasks/[id]/stop-agent/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const TASK_ID = '11111111-1111-4111-8111-111111111111';

function makeRequest() {
  return new Request('http://localhost/api/tasks/' + TASK_ID + '/stop-agent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ init_data: 'test-init' }),
  }) as unknown as NextRequest;
}

function makeSupabase(opts: {
  task: Record<string, unknown> | null;
  freshTask?: Record<string, unknown> | null;
  latestExec?: { id: string; status: string } | null;
  rpcResult?: { data: unknown; error: null | { message: string } };
}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let taskReads = 0;

  const client = {
    from(table: string) {
      if (table === 'tasks') {
        return {
          select: () => {
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.maybeSingle = async () => {
              taskReads += 1;
              if (taskReads === 1) return { data: opts.task, error: null };
              return {
                data: opts.freshTask === undefined ? opts.task : opts.freshTask,
                error: null,
              };
            };
            return chain;
          },
        };
      }
      if (table === 'task_executions') {
        return {
          select: () => {
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.order = () => chain;
            chain.limit = () => chain;
            chain.maybeSingle = async () => ({ data: opts.latestExec ?? null, error: null });
            return chain;
          },
        };
      }
      throw new Error('unexpected table ' + table);
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return opts.rpcResult ?? { data: { success: true, already_cancelled: false }, error: null };
    },
    channel: () => ({ send: async () => undefined }),
  };
  return { client: client as never, rpcCalls };
}

describe('POST /api/tasks/[id]/stop-agent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequest).mockResolvedValue({ authenticated: true, profileId: 'profile-1' } as never);
    vi.mocked(extractInitData).mockResolvedValue('test-init' as never);
    vi.mocked(isWorkspaceMember).mockResolvedValue(true);
    vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({ id: 'actor-1' } as never);
  });

  it('успешно останавливает выполнение через ops_cancel и возвращает задачу', async () => {
    const task = {
      id: TASK_ID,
      workspace_id: 'ws-1',
      column: 'in_progress',
      active_claim_id: 'exec-1',
      assigned_to: 'agent-worker',
    };
    const freshTask = { ...task, column: 'backlog', assigned_to: null, active_claim_id: null };
    const { client, rpcCalls } = makeSupabase({ task, freshTask });
    vi.mocked(createServerClient).mockReturnValue(client as never);

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: TASK_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.task).toMatchObject({ column: 'backlog', active_claim_id: null });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toEqual({
      name: 'ops_cancel',
      args: { p_execution_id: 'exec-1', p_actor_worker_id: 'actor-1', p_reason: null },
    });
  });

  it('если active_claim_id пуст, берёт открытый execution из task_executions', async () => {
    const task = { id: TASK_ID, workspace_id: 'ws-1', column: 'in_progress', active_claim_id: null };
    const { client, rpcCalls } = makeSupabase({
      task,
      freshTask: { ...task, column: 'backlog' },
      latestExec: { id: 'exec-open', status: 'open' },
    });
    vi.mocked(createServerClient).mockReturnValue(client as never);

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: TASK_ID }) });
    expect(res.status).toBe(200);
    expect(rpcCalls[0].args.p_execution_id).toBe('exec-open');
  });

  it('409, если задача сейчас не выполняется агентом', async () => {
    const task = { id: TASK_ID, workspace_id: 'ws-1', column: 'backlog', active_claim_id: null };
    const { client, rpcCalls } = makeSupabase({
      task,
      latestExec: { id: 'exec-old', status: 'closed' },
    });
    vi.mocked(createServerClient).mockReturnValue(client as never);

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: TASK_ID }) });
    expect(res.status).toBe(409);
    expect(rpcCalls).toHaveLength(0);
  });

  it('идемпотентно отвечает success для уже отменённого execution', async () => {
    const task = { id: TASK_ID, workspace_id: 'ws-1', column: 'backlog', active_claim_id: null };
    const { client, rpcCalls } = makeSupabase({
      task,
      latestExec: { id: 'exec-cancelled', status: 'cancelled' },
    });
    vi.mocked(createServerClient).mockReturnValue(client as never);

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: TASK_ID }) });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.already_cancelled).toBe(true);
    expect(rpcCalls).toHaveLength(0);
  });

  it('пробрасывает forbidden от ops_cancel как 403 с понятным текстом', async () => {
    const task = { id: TASK_ID, workspace_id: 'ws-1', column: 'in_progress', active_claim_id: 'exec-1' };
    const { client } = makeSupabase({
      task,
      rpcResult: { data: { error: { code: 'forbidden' } }, error: null },
    });
    vi.mocked(createServerClient).mockReturnValue(client as never);

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: TASK_ID }) });
    const body = await res.json();
    expect(res.status).toBe(403);
    expect(String(body.error)).toContain('Недостаточно прав');
  });
});
