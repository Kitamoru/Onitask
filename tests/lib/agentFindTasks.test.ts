/**
 * find_tasks — read-only поиск задач доски.
 *
 * Мокается только клиент БД: поиск целиком в agent_find_tasks (миграция 159),
 * поэтому тесты фиксируют контракт: что уходит в SQL (доска, запрос,
 * include_subtasks, лимит, курсор), что возвращается агенту (total/truncated/
 * next_cursor) и что именованные отказы функции не превращаются в 500.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => 'agent-worker'),
}));

import { findTasks } from '@core/domain/agent/findTasks';
import { getSupabaseClient } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

interface FakeOptions {
  rpcResult?: unknown;
  rpcError?: { message: string } | null;
}

function useClient(opts: FakeOptions = {}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: opts.rpcResult ?? null, error: opts.rpcError ?? null };
    },
  };
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return { rpcCalls };
}

const key = {
  workspaceId: WS,
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyAgentName: 'agent-1',
  keyOwnerWorkerId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' as string | null,
  keyOwnerRole: 'owner' as string | null,
};

const ctx = { key, agentName: 'agent-1' };

const row = (over: Row = {}): Row => ({
  id: 'task-1',
  title: 'Agent task',
  column: 'backlog',
  assigned_to: null,
  reviewer_id: null,
  version: 3,
  is_inbox: false,
  is_blocked: false,
  task_number: 39,
  full_id: 'ONIT-39',
  parent_task_id: null,
  created_at: '2026-12-01T00:00:00Z',
  ...over,
});

const call = async (over: Record<string, unknown> = {}) => {
  const result = await findTasks({
    ...ctx,
    query: 'ONIT-39',
    ...over,
  } as never);
  if (!result.success) throw new Error('expected a successful search');
  return result;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('find_tasks — валидация', () => {
  it('пустой запрос — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({ rpcResult: { total: 0, truncated: false, tasks: [] } });

    for (const query of ['', '   ', undefined]) {
      await expect(findTasks({ ...ctx, query } as never)).rejects.toMatchObject({
        code: 400,
        type: 'invalid_params',
      });
    }
    expect(rpcCalls).toHaveLength(0);
  });

  it('слишком длинный запрос — invalid_params', async () => {
    const { rpcCalls } = useClient({ rpcResult: { total: 0, truncated: false, tasks: [] } });

    await expect(call({ query: 'x'.repeat(201) })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    expect(rpcCalls).toHaveLength(0);
  });

  it('невалидный лимит и курсор — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({ rpcResult: { total: 0, truncated: false, tasks: [] } });

    await expect(call({ limit: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(call({ cursor: 'мусор!!' })).rejects.toMatchObject({ type: 'invalid_params' });
    expect(rpcCalls).toHaveLength(0);
  });
});

describe('find_tasks — UUID и фильтр колонки', () => {
  it('UUID уходит в SQL как есть: разбор префикса его не портит', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 1, truncated: false, next_cursor: null, tasks: [row()] },
    });

    const uuid = '9abd4398-6738-460e-8543-082f23a846a5';
    await call({ query: uuid });

    expect(rpcCalls[0].args.p_query).toBe(uuid);
  });

  it('column уходит в SQL, без него — null', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 1, truncated: false, next_cursor: null, tasks: [row()] },
    });

    await call({ column: 'in_progress' });
    await call();

    expect(rpcCalls[0].args.p_column).toBe('in_progress');
    expect(rpcCalls[1].args.p_column).toBeNull();
  });

  it('невалидная колонка — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 0, truncated: false, next_cursor: null, tasks: [] },
    });

    await expect(call({ column: 'archive' })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    expect(rpcCalls).toHaveLength(0);
  });

  it('invalid_column из RPC — invalid_params, а не 500', async () => {
    useClient({ rpcError: { message: 'invalid_column' } });

    await expect(call()).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
  });
});

describe('find_tasks — контракт с RPC', () => {
  it('в SQL уходят доска, запрос, флаг подзадач, лимит и курсор', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 1, truncated: false, next_cursor: null, tasks: [row()] },
    });

    const result = await call({ include_subtasks: true, limit: 5000 });

    expect(rpcCalls[0].name).toBe('agent_find_tasks');
    expect(rpcCalls[0].args).toMatchObject({
      p_workspace_id: WS,
      p_query: 'ONIT-39',
      p_include_subtasks: true,
      p_limit: 200,
      p_cursor: null,
    });
    expect(result).toMatchObject({ total: 1, truncated: false, next_cursor: null });
    expect(result.tasks[0]).toMatchObject({ full_id: 'ONIT-39', parent_task_id: null });
  });

  it('подзадачи по умолчанию скрыты', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 0, truncated: false, next_cursor: null, tasks: [] },
    });

    await call();

    expect(rpcCalls[0].args.p_include_subtasks).toBe(false);
  });

  it('next_cursor — непрозрачный ключ (created_at, id)', async () => {
    const cursor = { created_at: '2026-12-02T00:00:00Z', id: 'task-9' };
    const { rpcCalls } = useClient({
      rpcResult: { total: 40, truncated: true, next_cursor: cursor, tasks: [row()] },
    });

    const first = await call();
    await call({ cursor: first.next_cursor });

    expect(first.truncated).toBe(true);
    expect(rpcCalls[1].args.p_cursor).toEqual({
      created_at: cursor.created_at,
      id: cursor.id,
      blocking_value: null,
    });
  });

  it('чужой префикс full_id — invalid_params, а не 500 и не пустой результат', async () => {
    useClient({ rpcError: { message: 'invalid_prefix' } });

    await expect(call({ query: 'OTHER-12' })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
  });

  it('прочая ошибка RPC — internal_error', async () => {
    useClient({ rpcError: { message: 'boom' } });

    await expect(call()).rejects.toMatchObject({ code: 500, type: 'internal_error' });
  });

  it('truncated без next_cursor — отказ, а не молчаливая потеря хвоста', async () => {
    useClient({
      rpcResult: { total: 40, truncated: true, next_cursor: null, tasks: [row()] },
    });

    await expect(call()).rejects.toMatchObject({ code: 500, type: 'internal_error' });
  });
});
