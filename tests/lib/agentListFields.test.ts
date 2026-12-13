/**
 * Произвольные поля задачи в листинге (MCP §4.1/§4.2).
 *
 * Мокается ТОЛЬКО клиент БД: проверяется РЕАЛЬНОЕ поведение домена — что
 * запрошенные поля действительно доезжают в ответ, что неизвестное поле —
 * отказ, и что догрузка идёт ОДНИМ запросом на страницу (а не N+1).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => 'agent-worker'),
}));

import { getTasksByColumn } from '@core/domain/agent/getTasksByColumn';
import { findTasks } from '@core/domain/agent/findTasks';
import { getSupabaseClient } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

function buildClient(opts: {
  rpcResult?: unknown;
  fieldRows?: Row[];
}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const fieldQueries: Array<{ filters: Record<string, unknown>; select: string }> = [];

  const client = {
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      let selected = '';
      const self: Record<string, unknown> = {};

      self.select = (columns: string) => {
        selected = columns;
        return self;
      };
      self.eq = (column: string, value: unknown) => {
        filters[column] = value;
        return self;
      };
      self.in = (column: string, values: unknown[]) => {
        filters[column] = values;
        return self;
      };
      self.then = (onFulfilled: (value: unknown) => unknown) => {
        if (table !== 'tasks') {
          return Promise.resolve({ data: [], error: null }).then(onFulfilled);
        }
        fieldQueries.push({ filters, select: selected });
        const ids = (filters.id as string[]) ?? [];
        const data = (opts.fieldRows ?? []).filter((row) =>
          ids.includes(row.id as string),
        );
        return Promise.resolve({ data, error: null }).then(onFulfilled);
      };

      return self;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: opts.rpcResult ?? null, error: null };
    },
  };

  return { client, rpcCalls, fieldQueries };
}

function useClient(opts: { rpcResult?: unknown; fieldRows?: Row[] } = {}) {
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
  ...over,
});

const listing = {
  total: 1,
  truncated: false,
  next_cursor: null,
  tasks: [row()],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('get_tasks_by_column — fields', () => {
  it('запрошенные поля доезжают в ответ', async () => {
    const { fieldQueries } = useClient({
      rpcResult: listing,
      fieldRows: [
        {
          id: 'task-1',
          priority: 'high',
          deadline: '2026-12-20T00:00:00Z',
          tags: ['a', 'b'],
        },
      ],
    });

    const result = await getTasksByColumn({
      ...ctx,
      column: 'backlog',
      fields: ['priority', 'deadline', 'tags'],
    } as never);

    if (!result.success) throw new Error('expected success');
    expect(result.tasks[0].priority).toBe('high');
    expect(result.tasks[0].deadline).toBe('2026-12-20T00:00:00Z');
    expect(result.tasks[0].tags).toEqual(['a', 'b']);
    // Догрузка — ОДИН запрос на страницу.
    expect(fieldQueries).toHaveLength(1);
    expect(fieldQueries[0].filters.workspace_id).toBe(WS);
  });

  it('description по-прежнему приходит из SQL-флага, без догрузки', async () => {
    const { rpcCalls, fieldQueries } = useClient({
      rpcResult: {
        ...listing,
        tasks: [row({ description: 'описание' })],
      },
    });

    const result = await getTasksByColumn({
      ...ctx,
      column: 'backlog',
      fields: ['description'],
    } as never);

    if (!result.success) throw new Error('expected success');
    expect(rpcCalls[0].args.p_include_description).toBe(true);
    expect(result.tasks[0].description).toBe('описание');
    expect(fieldQueries).toHaveLength(0);
  });

  it('без fields догрузки нет', async () => {
    const { fieldQueries } = useClient({ rpcResult: listing });

    const result = await getTasksByColumn({
      ...ctx,
      column: 'backlog',
    } as never);

    if (!result.success) throw new Error('expected success');
    expect(fieldQueries).toHaveLength(0);
    expect('priority' in result.tasks[0]).toBe(false);
  });

  it('неизвестное поле — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({ rpcResult: listing });

    await expect(
      getTasksByColumn({
        ...ctx,
        column: 'backlog',
        fields: ['comments'],
      } as never),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expect(rpcCalls).toHaveLength(0);
  });
});

describe('find_tasks — fields', () => {
  it('запрошенные поля доезжают в ответ', async () => {
    const { fieldQueries } = useClient({
      rpcResult: listing,
      fieldRows: [{ id: 'task-1', priority: 'low', complexity: 2 }],
    });

    const result = await findTasks({
      ...ctx,
      query: 'ONIT-39',
      fields: ['priority', 'complexity'],
    } as never);

    if (!result.success) throw new Error('expected success');
    expect(result.tasks[0].priority).toBe('low');
    expect(result.tasks[0].complexity).toBe(2);
    expect(fieldQueries).toHaveLength(1);
  });

  it('неизвестное поле — invalid_params, RPC не вызывается', async () => {
    const { rpcCalls } = useClient({ rpcResult: listing });

    await expect(
      findTasks({
        ...ctx,
        query: 'ONIT-39',
        fields: ['nope'],
      } as never),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expect(rpcCalls).toHaveLength(0);
  });
});
