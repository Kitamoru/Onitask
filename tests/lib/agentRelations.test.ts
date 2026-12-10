/**
 * add_relation / remove_relation — симметричная пара инструментов.
 *
 * Мокаются только БД, квота и аудит: права (assertAgentCanEdit на обе задачи),
 * гард открытого execution, идемпотентность и маппинг ошибок RPC выполняются
 * реально. Тесты проверяют поведение, а не текст исходников.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HUMAN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  checkAndDecrementQuota: vi.fn(async () => {}),
  checkTaskCreationRateLimit: vi.fn(async () => {}),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
  readAgentQuota: vi.fn(async () => ({
    success: true,
    used: 1,
    max: 100,
    remaining: 99,
    kind: 'work',
    resets_at: '2026-12-11T00:00:00.000Z',
    work: { used: 1, max: 100, remaining: 99 },
    board: { used: 0, max: 500, remaining: 500 },
  })),
  quotaResetAtUtc: vi.fn(() => new Date('2026-12-11T00:00:00.000Z')),
}));

import { addRelation } from '@core/domain/agent/addRelation';
import { removeRelation } from '@core/domain/agent/removeRelation';
import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;
type Db = Record<string, Row[]>;

type RpcResult = { data: unknown; error: { code?: string; message: string } | null };

interface Client {
  from: (table: string) => unknown;
  rpc: (name: string, args: Record<string, unknown>) => Promise<RpcResult>;
  __rpcCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

function buildClient(
  db: Db,
  rpcImpl: (name: string, args: Record<string, unknown>) => RpcResult,
): Client {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    const self: Record<string, unknown> = {};
    const rows = () => (db[table] ??= []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    self.select = () => self;
    self.eq = (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return self;
    };
    self.is = (column: string, value: unknown) => {
      filters.push((row) => (row[column] ?? null) === value);
      return self;
    };
    self.in = (column: string, values: unknown[]) => {
      filters.push((row) => values.includes(row[column]));
      return self;
    };
    self.maybeSingle = async () => ({ data: matches()[0] ?? null, error: null });
    self.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve({ data: matches(), error: null }).then(onFulfilled, onRejected);

    return self;
  };

  return {
    from: (table: string) => chain(table),
    rpc: async (name, args) => {
      rpcCalls.push({ name, args });
      return rpcImpl(name, args);
    },
    __rpcCalls: rpcCalls,
  };
}

const key = {
  workspaceId: WS,
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyAgentName: 'agent-1',
  keyOwnerWorkerId: OWNER_ID as string | null,
  keyOwnerRole: 'owner' as string | null,
};

const ctx = { key, agentName: 'agent-1' };

const task = (over: Row = {}): Row => ({
  id: 'task-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: AGENT_WORKER_ID,
  assigned_to: null,
  column: 'backlog',
  version: 3,
  needs_human: false,
  title: 'Agent task',
  description: null,
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: null,
  is_blocked: false,
  ...over,
});

const otherTask = (over: Row = {}) =>
  task({ id: 'task-2', title: 'Other task', ...over });

let client: Client;

function useDb(seed: Partial<Db> = {}, rpcImpl?: (name: string, args: Record<string, unknown>) => RpcResult) {
  const db = { tasks: [], task_relations: [], task_executions: [], ...seed } as Db;
  client = buildClient(db, rpcImpl ?? defaultRpc);
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return db;
}

const defaultRpc = (name: string): RpcResult =>
  name === 'create_task_block_relation'
    ? { data: 'rel-new', error: null }
    : {
        data: {
          relation_id: 'rel-1',
          affected_task: { id: 'task-1', is_blocked: false, version: 4 },
        },
        error: null,
      };

beforeEach(() => {
  vi.clearAllMocks();
  key.keyOwnerWorkerId = OWNER_ID;
  key.keyOwnerRole = 'owner';
});

const add = (over: Partial<{ task_id: string; related_task_id: string; direction: string }> = {}) =>
  addRelation({
    ...ctx,
    task_id: 'task-1',
    related_task_id: 'task-2',
    direction: 'blocked_by',
    ...over,
  } as never);

const remove = (over: Partial<{ task_id: string; related_task_id: string; direction: string }> = {}) =>
  removeRelation({
    ...ctx,
    task_id: 'task-1',
    related_task_id: 'task-2',
    direction: 'blocked_by',
    ...over,
  } as never);

describe('add_relation', () => {
  it('создаёт связь через RPC и пишет аудит', async () => {
    useDb({ tasks: [task(), otherTask()] });

    const result = await add();

    expect(result).toMatchObject({
      success: true,
      relation_id: 'rel-new',
      already_exists: false,
    });
    expect(client.__rpcCalls).toHaveLength(1);
    expect(client.__rpcCalls[0]).toMatchObject({
      name: 'create_task_block_relation',
      args: {
        p_workspace_id: WS,
        p_from_task_id: 'task-2',
        p_to_task_id: 'task-1',
        p_created_by: AGENT_WORKER_ID,
      },
    });
    expect(checkAndDecrementQuota).toHaveBeenCalledTimes(1);
    expect(checkAndDecrementQuota).toHaveBeenCalledWith(WS, 'agent-1', 'board');
    expect(vi.mocked(logAgentEvent).mock.calls[0][2]).toBe('add_relation');
  });

  it('повторный вызов идемпотентен: already_exists, без RPC, квоты и аудита', async () => {
    useDb({
      tasks: [task(), otherTask()],
      task_relations: [
        {
          id: 'rel-existing',
          workspace_id: WS,
          from_task_id: 'task-2',
          to_task_id: 'task-1',
          relation_type: 'blocks',
          created_by: AGENT_WORKER_ID,
        },
      ],
    });

    const result = await add();

    expect(result).toMatchObject({
      success: true,
      relation_id: 'rel-existing',
      already_exists: true,
    });
    expect(client.__rpcCalls).toHaveLength(0);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
    expect(logAgentEvent).not.toHaveBeenCalled();
  });

  it('гонка (23505) отвечает тем же идемпотентным результатом', async () => {
    const db = useDb(
      { tasks: [task(), otherTask()] },
      (name) =>
        name === 'create_task_block_relation'
          ? { data: null, error: { code: '23505', message: 'duplicate key' } }
          : defaultRpc(name),
    );

    // Параллельный вызов успел вставить связь между нашей проверкой и RPC.
    const originalRpc = client.rpc;
    client.rpc = async (name, args) => {
      const result = await originalRpc(name, args);
      db.task_relations.push({
        id: 'rel-raced',
        workspace_id: WS,
        from_task_id: 'task-2',
        to_task_id: 'task-1',
        relation_type: 'blocks',
        created_by: AGENT_WORKER_ID,
      });
      return result;
    };

    const result = await add();

    expect(result).toMatchObject({ relation_id: 'rel-raced', already_exists: true });
    expect(logAgentEvent).not.toHaveBeenCalled();
  });

  it('агент не автор и не исполнитель второй задачи — 403, RPC не вызывается', async () => {
    useDb({
      tasks: [
        task(),
        otherTask({ created_by: HUMAN_ID, assigned_to: HUMAN_ID }),
      ],
    });

    await expect(add()).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
    expect(client.__rpcCalls).toHaveLength(0);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('потолок владельца ключа: member без прав на задачу ограничивает агента', async () => {
    key.keyOwnerRole = 'member';
    useDb({
      tasks: [
        task(),
        otherTask({ created_by: HUMAN_ID, assigned_to: AGENT_WORKER_ID }),
      ],
    });

    await expect(add()).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
    expect(client.__rpcCalls).toHaveLength(0);
  });

  it('открытый execution на связанной задаче — 409, RPC не вызывается', async () => {
    useDb({
      tasks: [task(), otherTask()],
      task_executions: [{ id: 'e-1', workspace_id: WS, task_id: 'task-2', status: 'open' }],
    });

    await expect(add()).rejects.toMatchObject({
      code: 409,
      type: 'relation_active_execution',
    });
    expect(client.__rpcCalls).toHaveLength(0);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('эскалированная задача заморожена — 409', async () => {
    useDb({ tasks: [task({ needs_human: true }), otherTask()] });

    await expect(add()).rejects.toMatchObject({ code: 409, type: 'task_escalated' });
    expect(client.__rpcCalls).toHaveLength(0);
  });

  it('связь с самой собой — 400 до похода в БД', async () => {
    useDb({ tasks: [task()] });

    await expect(add({ related_task_id: 'task-1' })).rejects.toMatchObject({
      code: 400,
      type: 'relation_self_link',
    });
    expect(client.__rpcCalls).toHaveLength(0);
  });

  it('цикл из RPC отдаётся как 409 circular_dependency', async () => {
    useDb({ tasks: [task(), otherTask()] }, (name) =>
      name === 'create_task_block_relation'
        ? { data: null, error: { message: 'circular_dependency' } }
        : defaultRpc(name),
    );

    await expect(add()).rejects.toMatchObject({
      code: 409,
      type: 'circular_dependency',
    });
  });
});

describe('remove_relation', () => {
  const agentRelation = (over: Row = {}): Row => ({
    id: 'rel-1',
    workspace_id: WS,
    from_task_id: 'task-2',
    to_task_id: 'task-1',
    relation_type: 'blocks',
    created_by: AGENT_WORKER_ID,
    ...over,
  });

  it('снимает собственную связь через RPC и пишет аудит', async () => {
    useDb({
      tasks: [task(), otherTask()],
      task_relations: [agentRelation()],
    });

    const result = await remove();

    expect(result).toMatchObject({
      success: true,
      relation_id: 'rel-1',
      already_removed: false,
    });
    expect(client.__rpcCalls[0]).toMatchObject({
      name: 'delete_task_block_relation',
      args: {
        p_workspace_id: WS,
        p_task_id: 'task-1',
        p_relation_id: 'rel-1',
      },
    });
    expect(checkAndDecrementQuota).toHaveBeenCalledTimes(1);
    expect(checkAndDecrementQuota).toHaveBeenCalledWith(WS, 'agent-1', 'board');
    expect(vi.mocked(logAgentEvent).mock.calls[0][2]).toBe('remove_relation');
  });

  it('связь человека снять нельзя — 403 relation_not_owned', async () => {
    useDb({
      tasks: [task(), otherTask()],
      task_relations: [agentRelation({ created_by: HUMAN_ID })],
    });

    await expect(remove()).rejects.toMatchObject({
      code: 403,
      type: 'relation_not_owned',
    });
    expect(client.__rpcCalls).toHaveLength(0);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('связь без авторства (NULL) снять нельзя — fail-closed', async () => {
    useDb({
      tasks: [task(), otherTask()],
      task_relations: [agentRelation({ created_by: null })],
    });

    await expect(remove()).rejects.toMatchObject({
      code: 403,
      type: 'relation_not_owned',
    });
    expect(client.__rpcCalls).toHaveLength(0);
  });

  it('связи уже нет — идемпотентный ответ без RPC, квоты и аудита', async () => {
    useDb({ tasks: [task(), otherTask()] });

    const result = await remove();

    expect(result).toMatchObject({ success: true, already_removed: true });
    expect(client.__rpcCalls).toHaveLength(0);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
    expect(logAgentEvent).not.toHaveBeenCalled();
  });

  it('открытый execution — 409, RPC не вызывается', async () => {
    useDb({
      tasks: [task(), otherTask()],
      task_relations: [agentRelation()],
      task_executions: [{ id: 'e-1', workspace_id: WS, task_id: 'task-1', status: 'open' }],
    });

    await expect(remove()).rejects.toMatchObject({
      code: 409,
      type: 'relation_active_execution',
    });
    expect(client.__rpcCalls).toHaveLength(0);
  });

  it('нет прав на вторую задачу — 403, связь не тронута', async () => {
    useDb({
      tasks: [task(), otherTask({ created_by: HUMAN_ID, assigned_to: HUMAN_ID })],
      task_relations: [agentRelation()],
    });

    await expect(remove()).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
    expect(client.__rpcCalls).toHaveLength(0);
  });

  it('гонка (relation_not_found) отвечает already_removed', async () => {
    useDb(
      { tasks: [task(), otherTask()], task_relations: [agentRelation()] },
      (name) =>
        name === 'delete_task_block_relation'
          ? { data: null, error: { message: 'relation_not_found' } }
          : defaultRpc(name),
    );

    const result = await remove();

    expect(result).toMatchObject({ already_removed: true, relation_id: null });
    expect(logAgentEvent).not.toHaveBeenCalled();
  });
});
