/**
 * get_tasks_by_column — постраничный листинг колонки.
 *
 * Мокается только БД: листинг идёт через RPC agent_list_tasks_by_column
 * (миграция 158), поэтому тесты проверяют контракт между доменом и функцией:
 * что именно уходит в SQL (лимит, курсор, фильтр по воркеру), что агент
 * получает обратно (total/truncated/next_cursor всегда) и что домен отказывает
 * на противоречивом ответе, а не молча теряет хвост.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const WS = 'ws-1';
const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
}));

import { getTasksByColumn } from '@core/domain/agent/getTasksByColumn';
import { getSupabaseClient } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

interface FakeOptions {
  worker?: Row | null;
  rpcResult?: unknown;
  rpcError?: { message: string } | null;
}

function buildClient(opts: FakeOptions = {}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const client = {
    from: (table: string) => {
      const filters: Array<(row: Row) => boolean> = [];
      const self: Record<string, unknown> = {};
      const rows = () => (table === 'workers' ? [opts.worker ?? null].filter(Boolean) as Row[] : []);
      self.select = () => self;
      self.eq = (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return self;
      };
      self.maybeSingle = async () => ({
        data: rows().filter((row) => filters.every((f) => f(row)))[0] ?? null,
        error: null,
      });
      return self;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: opts.rpcResult ?? null, error: opts.rpcError ?? null };
    },
  };

  return { client, rpcCalls };
}

function useClient(opts: FakeOptions = {}) {
  const built = buildClient(opts);
  vi.mocked(getSupabaseClient).mockReturnValue(built.client as never);
  return built;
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
  created_at: '2026-12-01T00:00:00Z',
  blocking_value: null,
  ...over,
});

const call = async (over: Record<string, unknown> = {}) => {
  const result = await getTasksByColumn({
    ...ctx,
    column: 'backlog',
    ...over,
  } as never);
  // DomainResult — union; успешные тесты работают с узким типом.
  if (!result.success) throw new Error('expected a successful listing');
  return result;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('get_tasks_by_column — контракт с RPC', () => {
  it('total, truncated и next_cursor присутствуют всегда', async () => {
    const { rpcCalls } = useClient({
      rpcResult: {
        total: 50,
        truncated: true,
        next_cursor: { created_at: '2026-12-02T00:00:00Z', id: 'task-9', blocking_value: null },
        tasks: [row(), row({ id: 'task-2', task_number: 40, full_id: 'ONIT-40' })],
      },
    });

    const result = await call();

    expect(result).toMatchObject({ success: true, total: 50, truncated: true });
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]).toMatchObject({ id: 'task-1', full_id: 'ONIT-39' });
    expect(typeof result.next_cursor).toBe('string');
    expect(rpcCalls[0].name).toBe('agent_list_tasks_by_column');
    expect(rpcCalls[0].args).toMatchObject({
      p_workspace_id: WS,
      p_column: 'backlog',
      p_limit: 20,
      p_cursor: null,
    });
  });

  it('next_cursor — непрозрачный ключ (created_at, id): следующая страница передаёт его в SQL', async () => {
    const cursor = { created_at: '2026-12-02T00:00:00Z', id: 'task-9', blocking_value: null };
    const { rpcCalls } = useClient({
      rpcResult: { total: 50, truncated: true, next_cursor: cursor, tasks: [row()] },
    });

    const first = await call();
    await call({ cursor: first.next_cursor });

    expect(rpcCalls[1].args.p_cursor).toEqual(cursor);
  });

  it('лимит зажимается до 200', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 0, truncated: false, next_cursor: null, tasks: [] },
    });

    await call({ limit: 5000 });

    expect(rpcCalls[0].args.p_limit).toBe(200);
  });

  it('невалидный лимит — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 0, truncated: false, next_cursor: null, tasks: [] },
    });

    for (const limit of [0, -1, 1.5, '10']) {
      await expect(call({ limit })).rejects.toMatchObject({
        code: 400,
        type: 'invalid_params',
      });
    }
    expect(rpcCalls).toHaveLength(0);
  });

  it('невалидный курсор — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 0, truncated: false, next_cursor: null, tasks: [] },
    });

    await expect(call({ cursor: 'not-a-cursor!!' })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    await expect(
      call({ cursor: btoa(JSON.stringify({ created_at: 'nope', id: 'x' })) }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expect(rpcCalls).toHaveLength(0);
  });

  it('truncated без next_cursor — отказ, а не молчаливая потеря хвоста', async () => {
    useClient({
      rpcResult: { total: 50, truncated: true, next_cursor: null, tasks: [row()] },
    });

    await expect(call()).rejects.toMatchObject({
      code: 500,
      type: 'internal_error',
    });
  });

  it('ошибка RPC — internal_error', async () => {
    useClient({ rpcError: { message: 'boom' } });

    await expect(call()).rejects.toMatchObject({
      code: 500,
      type: 'internal_error',
    });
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

  it('blocking_value попадает в задачу только когда функция его посчитала', async () => {
    useClient({
      rpcResult: {
        total: 2,
        truncated: false,
        next_cursor: null,
        tasks: [row({ blocking_value: 5 }), row({ id: 'task-2', blocking_value: null })],
      },
    });

    const result = await call({ sort_by_blocking_value: true });

    expect(result.tasks[0].blocking_value).toBe(5);
    expect('blocking_value' in result.tasks[1]).toBe(false);
  });
});

describe('get_tasks_by_column — fields', () => {
  it('без fields описания в ответе нет и в SQL флаг не уходит', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 1, truncated: false, next_cursor: null, tasks: [row()] },
    });

    const result = await call();

    expect(rpcCalls[0].args.p_include_description).toBe(false);
    expect('description' in result.tasks[0]).toBe(false);
  });

  it("fields: ['description'] — флаг уходит в SQL, описание попадает в задачу", async () => {
    const { rpcCalls } = useClient({
      rpcResult: {
        total: 1,
        truncated: false,
        next_cursor: null,
        tasks: [row({ description: 'описание задачи' })],
      },
    });

    const result = await call({ fields: ['description'] });

    expect(rpcCalls[0].args.p_include_description).toBe(true);
    expect(result.tasks[0].description).toBe('описание задачи');
  });

  it('неизвестное поле — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({
      rpcResult: { total: 0, truncated: false, next_cursor: null, tasks: [] },
    });

    await expect(call({ fields: ['comments'] })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    expect(rpcCalls).toHaveLength(0);
  });
});

describe('get_tasks_by_column — assigned_to_me', () => {
  it('воркер агента не найден — пустой результат с полными полями, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({ worker: null });

    const result = await call({ assigned_to_me: true });

    expect(result).toMatchObject({
      success: true,
      tasks: [],
      total: 0,
      truncated: false,
      next_cursor: null,
    });
    expect(rpcCalls).toHaveLength(0);
  });

  it('воркер найден — его id уходит в SQL, а не фильтруется в приложении', async () => {
    const { rpcCalls } = useClient({
      worker: { id: AGENT_WORKER_ID, source_id: 'agent::agent-1', workspace_id: WS },
      rpcResult: { total: 1, truncated: false, next_cursor: null, tasks: [row()] },
    });

    await call({ assigned_to_me: true });

    expect(rpcCalls[0].args.p_agent_worker_id).toBe(AGENT_WORKER_ID);
  });
});

