/**
 * Симметрия прав агента с UI для move_task / escalate_task / handoff_task.
 *
 * До 2026-12-09 эти инструменты прав не проверяли ВООБЩЕ: агент с ключом мог
 * двигать любую задачу доски, эскалировать чужую и «застолбить» нераспределённую
 * задачу из любой колонки (UI разрешает claim только из backlog).
 *
 * Мокается только БД и квота/аудит — правило прав и проверки выполняются реально.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HUMAN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_AGENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  checkAndDecrementQuota: vi.fn(async () => {}),
  checkTaskCreationRateLimit: vi.fn(async () => {}),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
}));

import { moveTask } from '@core/domain/agent/moveTask';
import { escalateTask } from '@core/domain/agent/escalateTask';
import { handoffTask } from '@core/domain/agent/handoffTask';
import { getSupabaseClient } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

function buildClient(tasks: Row[]) {
  const state = { updates: [] as Row[] };

  const chain = (table: string) => {
    const filters: Record<string, unknown> = {};
    let mode: 'select' | 'update' = 'select';
    const self: Record<string, unknown> = {};

    const rowsFor = () =>
      table === 'tasks'
        ? tasks.filter((row) =>
            Object.entries(filters).every(([col, value]) => row[col] === value),
          )
        : [];

    const resolve = () =>
      mode === 'update'
        ? { data: [{ id: filters.id }], error: null }
        : { data: rowsFor(), error: null };

    self.select = () => self;
    self.update = (values: Row) => {
      mode = 'update';
      state.updates.push(values);
      return self;
    };
    self.eq = (column: string, value: unknown) => {
      filters[column] = value;
      return self;
    };
    self.is = () => self;
    self.order = () => self;
    self.maybeSingle = async () => ({ data: rowsFor()[0] ?? null, error: null });
    self.single = async () => resolve();
    self.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(resolve()).then(onFulfilled, onRejected);

    return self;
  };

  const client = {
    from: (table: string) => chain(table),
    rpc: async () => ({ data: null, error: null }),
    __state: state,
  };

  return client as unknown as ReturnType<typeof getSupabaseClient> & {
    __state: typeof state;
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
  created_by: HUMAN_ID,
  assigned_to: AGENT_WORKER_ID,
  column: 'in_progress',
  version: 7,
  needs_human: false,
  reviewer_id: null,
  metadata: {},
  is_inbox: false,
  handoff_to: null,
  handoff_notes: null,
  ...over,
});

function useClient(tasks: Row[]) {
  const client = buildClient(tasks);
  vi.mocked(getSupabaseClient).mockReturnValue(client);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  key.keyOwnerWorkerId = OWNER_ID;
  key.keyOwnerRole = 'owner';
});

describe('move_task — симметрия с UI', () => {
  it('исполнитель может двигать свою задачу', async () => {
    const client = useClient([task()]);

    const result = await moveTask({
      ...ctx,
      task_id: 'task-1',
      target_column: 'review',
      version: 7,
    });

    expect(result.success).toBe(true);
    expect(client.__state.updates[0]).toMatchObject({ column: 'review' });
  });

  it('посторонний агент больше не может двигать чужую задачу', async () => {
    const client = useClient([
      task({ created_by: HUMAN_ID, assigned_to: HUMAN_ID }),
    ]);

    await expect(
      moveTask({
        ...ctx,
        task_id: 'task-1',
        target_column: 'done',
        version: 7,
      }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('claim из backlog без исполнителя — можно (как canClaim в UI)', async () => {
    const client = useClient([
      task({ column: 'backlog', assigned_to: null, created_by: HUMAN_ID }),
    ]);

    const result = await moveTask({
      ...ctx,
      task_id: 'task-1',
      target_column: 'in_progress',
      version: 7,
      claim: true,
    });

    expect(result.success).toBe(true);
    expect(client.__state.updates[0]).toMatchObject({
      assigned_to: AGENT_WORKER_ID,
    });
  });

  it('claim вне backlog — 403 (UI разрешает только backlog)', async () => {
    const client = useClient([
      task({ column: 'in_progress', assigned_to: null, created_by: HUMAN_ID }),
    ]);

    await expect(
      moveTask({
        ...ctx,
        task_id: 'task-1',
        target_column: 'in_progress',
        version: 7,
        claim: true,
      }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('member-владелец ключа без прав на задачу ограничивает и агента-исполнителя', async () => {
    key.keyOwnerRole = 'member';
    useClient([task({ created_by: HUMAN_ID, assigned_to: AGENT_WORKER_ID })]);

    await expect(
      moveTask({
        ...ctx,
        task_id: 'task-1',
        target_column: 'review',
        version: 7,
      }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
  });

  it('эскалированная задача заморожена', async () => {
    useClient([task({ needs_human: true })]);

    await expect(
      moveTask({
        ...ctx,
        task_id: 'task-1',
        target_column: 'review',
        version: 7,
      }),
    ).rejects.toMatchObject({ code: 409, type: 'task_escalated' });
  });
});

describe('escalate_task — симметрия с UI', () => {
  it('исполнитель может эскалировать свою задачу', async () => {
    const client = useClient([task()]);

    const result = await escalateTask({
      ...ctx,
      task_id: 'task-1',
      reason: 'blocked_by',
    });

    expect(result.success).toBe(true);
    expect(client.__state.updates[0]).toMatchObject({ needs_human: true });
  });

  it('посторонний агент не может эскалировать чужую задачу', async () => {
    const client = useClient([
      task({ created_by: HUMAN_ID, assigned_to: HUMAN_ID }),
    ]);

    await expect(
      escalateTask({ ...ctx, task_id: 'task-1', reason: 'out_of_scope' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('задача чужого агента: со-авторство владельцу не даётся', async () => {
    key.keyOwnerRole = 'member';
    useClient([
      task({ created_by: OTHER_AGENT_ID, assigned_to: AGENT_WORKER_ID }),
    ]);

    await expect(
      escalateTask({ ...ctx, task_id: 'task-1', reason: 'blocked_by' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
  });
});

describe('handoff_task — симметрия с UI', () => {
  it('посторонний агент не может передавать чужую задачу', async () => {
    const client = useClient([
      task({ created_by: HUMAN_ID, assigned_to: HUMAN_ID }),
    ]);

    await expect(
      handoffTask({
        ...ctx,
        task_id: 'task-1',
        target_agent: 'Minimax',
        handoff_notes: 'передаю',
      }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('эскалированная задача заморожена и для handoff', async () => {
    useClient([task({ needs_human: true })]);

    await expect(
      handoffTask({
        ...ctx,
        task_id: 'task-1',
        target_agent: 'Minimax',
        handoff_notes: 'передаю',
      }),
    ).rejects.toMatchObject({ code: 409, type: 'task_escalated' });
  });
});
