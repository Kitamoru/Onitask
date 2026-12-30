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

const TASK_ROW = {
  id: 'task-1',
  workspace_id: 'ws-1',
  column: 'in_progress',
  created_by: 'worker-1',
  assigned_to: 'worker-1',
  version: 7,
};

interface TableResult {
  data?: unknown;
  error?: unknown;
}

/**
 * Клиент-заглушка: маршрут зовёт только select/eq/maybeSingle, update/eq/select/
 * maybeSingle и upsert. Всё, что он записал, попадает в `calls` — тест проверяет
 * реальные аргументы, а не наличие вызова в тексте.
 */
function makeClient(options: {
  task?: TableResult;
  orphan?: TableResult;
  updated?: TableResult;
  run?: TableResult;
  upsertError?: unknown;
  outboxError?: unknown;
} = {}) {
  const calls: {
    eq: Array<[string, unknown]>;
    update: Record<string, unknown> | null;
    updates: Array<{ table: string; payload: Record<string, unknown> }>;
    upsert: { payload: Record<string, unknown>; options: Record<string, unknown> } | null;
  } = { eq: [], update: null, updates: [], upsert: null };

  const from = vi.fn((table: string) => {
    if (table === 'attention_item_state') {
      return {
        upsert: vi.fn(async (payload: Record<string, unknown>, opts: Record<string, unknown>) => {
          calls.upsert = { payload, options: opts };
          return { error: options.upsertError ?? null };
        }),
      };
    }

    let isUpdate = false;
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      calls.eq.push([column, value]);
      return chain;
    });
    chain.update = vi.fn((payload: Record<string, unknown>) => {
      isUpdate = true;
      calls.update = payload;
      calls.updates.push({ table, payload });
      return chain;
    });
    // Цепочка update(...).eq(...).eq(...) ждётся напрямую (отмена доставки).
    chain.then = (resolveValue: (value: unknown) => unknown) =>
      Promise.resolve(
        resolveValue({ error: table === 'dispatch_outbox' ? options.outboxError ?? null : null }),
      );
    chain.maybeSingle = vi.fn(async () => {
      if (table === 'tasks') {
        if (isUpdate) return options.updated ?? { data: { id: 'task-1' }, error: null };
        return options.task ?? { data: TASK_ROW, error: null };
      }
      if (table === 'orphan_blockers') return options.orphan ?? { data: { id: 'task-1' }, error: null };
      if (table === 'agent_runs') {
        return (
          options.run ?? {
            data: { id: 'run-1', task_id: 'task-1', workspace_id: 'ws-1', status: 'failed' },
            error: null,
          }
        );
      }
      return { data: null, error: null };
    });
    return chain;
  });

  return { client: { from }, calls };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

const VALID_BODY = {
  init_data: 'x',
  workspace_id: 'ws-1',
  kind: 'unblocked',
  ref_id: 'task-1',
  action: 'return_to_work',
};

const RELEASE_BODY = {
  init_data: 'x',
  workspace_id: 'ws-1',
  kind: 'failed',
  ref_id: 'run-1',
  action: 'release_task',
};

describe('POST /api/attention/queue/action — failed · release_task', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExtractInitData.mockResolvedValue('init-data');
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
    mockIsWorkspaceMember.mockResolvedValue(true);
    mockGetTaskWritePermission.mockResolvedValue({ canEdit: true });
    mockGetActiveWorkerInWorkspace.mockResolvedValue({ id: 'worker-actor', workspace_id: 'ws-1' });
  });

  it('снимает задачу с агента: исполнитель пустой, доставка отменена, сигнал закрыт', async () => {
    const { client, calls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { kind: 'failed', action: 'release_task', ref_id: 'run-1', task_id: 'task-1' },
    });

    // Задача остаётся без исполнителя.
    const taskUpdate = calls.updates.find((entry) => entry.table === 'tasks');
    expect(taskUpdate?.payload).toMatchObject({ assigned_to: null, needs_human: false });

    // Pending-доставка агенту отменена — иначе агент заберёт задачу снова.
    const outboxUpdate = calls.updates.find((entry) => entry.table === 'dispatch_outbox');
    expect(outboxUpdate?.payload).toMatchObject({ status: 'failed' });

    // Сигнал закрыт навсегда.
    expect(calls.upsert?.payload).toMatchObject({
      workspace_id: 'ws-1',
      item_kind: 'failed',
      item_ref: 'run-1',
    });
    expect(calls.upsert?.payload.processed_at).toBeTruthy();
  });

  it('409 item_not_current — прогона уже нет', async () => {
    const { client, calls } = makeClient({ run: { data: null, error: null } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'item_not_current' });
    expect(calls.update).toBeNull();
    expect(calls.upsert).toBeNull();
  });

  it('403 — нет прав на задачу, ничего не снимаем', async () => {
    mockGetTaskWritePermission.mockResolvedValue({ canEdit: false });
    const { client, calls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_BODY));

    expect(response.status).toBe(403);
    expect(calls.update).toBeNull();
    expect(calls.upsert).toBeNull();
  });

  it('409 conflict — версия задачи изменилась, отметку не ставим', async () => {
    const { client, calls } = makeClient({ updated: { data: null, error: null } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'conflict' });
    expect(calls.upsert).toBeNull();
  });
});

describe('POST /api/attention/queue/action — unblocked · return_to_work', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExtractInitData.mockResolvedValue('init-data');
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
    mockIsWorkspaceMember.mockResolvedValue(true);
    mockGetTaskWritePermission.mockResolvedValue({ canEdit: true });
    mockGetActiveWorkerInWorkspace.mockResolvedValue({ id: 'worker-actor', workspace_id: 'ws-1' });
  });

  it('401 без авторизации', async () => {
    mockAuthenticateRequest.mockResolvedValue({
      authenticated: false,
      error: 'invalid_init_data',
      status: 401,
    });
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(401);
    expect(client.from).not.toHaveBeenCalled();
  });

  it('403 not_a_member — чужой workspace, к базе не ходим', async () => {
    mockIsWorkspaceMember.mockResolvedValue(false);
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'not_a_member' });
    expect(client.from).not.toHaveBeenCalled();
  });

  it('400 unsupported_action — чужой вид/действие', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ ...VALID_BODY, kind: 'failed', action: 'retry' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'unsupported_action' });
  });

  it('409 item_not_current — задача уже не в orphan_blockers', async () => {
    const { client, calls } = makeClient({ orphan: { data: null, error: null } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'item_not_current' });
    expect(calls.update).toBeNull();
    expect(calls.upsert).toBeNull();
  });

  it('403 — нет прав на задачу, записи не делаем', async () => {
    mockGetTaskWritePermission.mockResolvedValue({ canEdit: false });
    const { client, calls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(403);
    expect(calls.update).toBeNull();
    expect(calls.upsert).toBeNull();
  });

  it('409 conflict — версия задачи изменилась, отметку не ставим', async () => {
    const { client, calls } = makeClient({ updated: { data: null, error: null } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'conflict' });
    expect(calls.upsert).toBeNull();
  });

  it('снимает блокировку с CAS по version и ставит постоянную отметку', async () => {
    const { client, calls } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { kind: 'unblocked', action: 'return_to_work', ref_id: 'task-1', task_id: 'task-1' },
    });

    expect(calls.update).toEqual({ is_blocked: false, version: 8 });
    expect(calls.eq).toContainEqual(['id', 'task-1']);
    expect(calls.eq).toContainEqual(['version', 7]);

    expect(calls.upsert).not.toBeNull();
    expect(calls.upsert?.payload).toMatchObject({
      workspace_id: 'ws-1',
      item_kind: 'unblocked',
      item_ref: 'task-1',
      processed_by: 'worker-actor',
    });
    expect(calls.upsert?.payload.processed_at).toBeTruthy();
    // Конфликтный ключ обязателен: PK таблицы — id, которого в payload нет.
    expect(calls.upsert?.options).toEqual({ onConflict: 'workspace_id,item_kind,item_ref' });
  });

  it('500 — ошибка записи состояния не выдаётся за успех', async () => {
    const { client } = makeClient({ upsertError: { message: 'boom' } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(VALID_BODY));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'database_error' });
  });
});


const STOPPED_TASK_ROW = {
  id: 'task-1',
  workspace_id: 'ws-1',
  column: 'backlog',
  created_by: 'worker-1',
  assigned_to: null,
  version: 5,
  metadata: { dispatch_blocked: true, stopped_by_name: 'Вадим', stop_reason: 'стоп' },
  active_claim_id: null,
};

const RESUME_BODY = {
  init_data: 'x',
  workspace_id: 'ws-1',
  kind: 'stopped',
  ref_id: 'exec-1',
  action: 'resume',
};

const RELEASE_STOPPED_BODY = {
  init_data: 'x',
  workspace_id: 'ws-1',
  kind: 'stopped',
  ref_id: 'exec-1',
  action: 'release_task',
};

function makeStoppedClient(options: {
  execution?: TableResult;
  task?: TableResult;
  updated?: TableResult;
  rpc?: TableResult;
  outboxError?: unknown;
} = {}) {
  const calls = {
    updates: [] as Array<{ table: string; payload: Record<string, unknown> }>,
    rpc: null as { name: string; args: Record<string, unknown> } | null,
  };

  const from = vi.fn((table: string) => {
    let isUpdate = false;
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.update = vi.fn((payload: Record<string, unknown>) => {
      isUpdate = true;
      calls.updates.push({ table, payload });
      return chain;
    });
    chain.then = (resolveValue: (value: unknown) => unknown) =>
      Promise.resolve(
        resolveValue({ error: table === 'dispatch_outbox' ? options.outboxError ?? null : null }),
      );
    chain.maybeSingle = vi.fn(async () => {
      if (table === 'task_executions') {
        return (
          options.execution ?? {
            data: { id: 'exec-1', task_id: 'task-1', workspace_id: 'ws-1' },
            error: null,
          }
        );
      }
      if (table === 'tasks') {
        if (isUpdate) return options.updated ?? { data: { id: 'task-1' }, error: null };
        return options.task ?? { data: STOPPED_TASK_ROW, error: null };
      }
      return { data: null, error: null };
    });
    return chain;
  });

  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    calls.rpc = { name, args };
    return (
      options.rpc ?? {
        data: {
          success: true,
          task_id: 'task-1',
          target_worker_id: 'worker-agent',
          target_agent_name: 'Onitask',
          resumed_original: true,
        },
        error: null,
      }
    );
  });

  return { client: { from, rpc }, calls };
}

describe('POST /api/attention/queue/action — stopped (ONIT-86)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExtractInitData.mockResolvedValue('init-data');
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
    mockIsWorkspaceMember.mockResolvedValue(true);
    mockGetTaskWritePermission.mockResolvedValue({ canEdit: true });
    mockGetActiveWorkerInWorkspace.mockResolvedValue({ id: 'worker-actor', workspace_id: 'ws-1' });
  });

  it('resume: вызывает RPC продолжения и возвращает выбранного агента', async () => {
    const { client, calls } = makeStoppedClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RESUME_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        kind: 'stopped',
        action: 'resume',
        ref_id: 'exec-1',
        task_id: 'task-1',
        target_worker_id: 'worker-agent',
        target_agent_name: 'Onitask',
      },
    });
    expect(calls.rpc).toEqual({
      name: 'operator_resume_stopped_task',
      args: {
        p_workspace_id: 'ws-1',
        p_task_id: 'task-1',
        p_actor_worker_id: 'worker-actor',
      },
    });
  });

  it('resume: нет доступных агентов → 409 no_available_agent', async () => {
    const { client } = makeStoppedClient({
      rpc: {
        data: { error: { code: 'no_available_agent', message: 'no agent' } },
        error: null,
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RESUME_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'no_available_agent' });
  });

  it('resume: задача уже не остановлена → 409 item_not_current, RPC не вызывается', async () => {
    const { client, calls } = makeStoppedClient({
      task: {
        data: { ...STOPPED_TASK_ROW, metadata: { dispatch_blocked: false } },
        error: null,
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RESUME_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'item_not_current' });
    expect(calls.rpc).toBeNull();
  });

  it('release_task: снимает dispatch_blocked и исполнителя, отменяет доставку', async () => {
    const { client, calls } = makeStoppedClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_STOPPED_BODY));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        kind: 'stopped',
        action: 'release_task',
        ref_id: 'exec-1',
        task_id: 'task-1',
      },
    });

    const taskUpdate = calls.updates.find((entry) => entry.table === 'tasks');
    expect(taskUpdate?.payload).toMatchObject({
      assigned_to: null,
      needs_human: false,
      version: 6,
    });
    const metadata = taskUpdate?.payload.metadata as Record<string, unknown>;
    expect(metadata.dispatch_blocked).toBeUndefined();
    expect(metadata.stopped_by_name).toBe('Вадим');

    const outboxUpdate = calls.updates.find((entry) => entry.table === 'dispatch_outbox');
    expect(outboxUpdate?.payload).toMatchObject({ status: 'failed' });
    expect(calls.rpc).toBeNull();
  });

  it('release_task: версия задачи изменилась → 409 conflict', async () => {
    const { client } = makeStoppedClient({ updated: { data: null, error: null } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_STOPPED_BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'conflict' });
  });

  it('403 — нет прав на задачу, ничего не меняем', async () => {
    mockGetTaskWritePermission.mockResolvedValue({ canEdit: false });
    const { client, calls } = makeStoppedClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(RELEASE_STOPPED_BODY));

    expect(response.status).toBe(403);
    expect(calls.updates).toHaveLength(0);
    expect(calls.rpc).toBeNull();
  });
});

