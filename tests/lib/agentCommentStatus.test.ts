/**
 * add_comment и get_agent_status.
 *
 * Мокаются только БД, квота и аудит: правило прав (assertAgentCanComment без
 * потолка владельца ключа) и валидация выполняются реально.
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
    used: 7,
    max: 100,
    remaining: 93,
    kind: 'work',
    resets_at: '2026-12-11T00:00:00.000Z',
    work: { used: 7, max: 100, remaining: 93 },
    board: { used: 160, max: 500, remaining: 340 },
  })),
  quotaResetAtUtc: vi.fn(() => new Date('2026-12-11T00:00:00.000Z')),
}));

import { addComment } from '@core/domain/agent/addComment';
import { getAgentStatus } from '@core/domain/agent/getAgentStatus';
import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
  readAgentQuota,
} from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

interface Client {
  from: (table: string) => unknown;
  __inserts: Array<{ table: string; row: Row }>;
}

function buildClient(tasks: Row[]): Client {
  const inserts: Array<{ table: string; row: Row }> = [];

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    const self: Record<string, unknown> = {};
    const rows = () => (table === 'tasks' ? tasks : []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    self.select = () => self;
    self.eq = (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return self;
    };
    self.maybeSingle = async () => ({ data: matches()[0] ?? null, error: null });
    self.insert = (row: Row) => {
      inserts.push({ table, row });
      const inserted = { id: 'comment-1', created_at: '2026-12-10T10:00:00Z', ...row };
      return {
        select: () => ({
          single: async () => ({ data: inserted, error: null }),
        }),
      };
    };
    self.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve({ data: matches(), error: null }).then(onFulfilled, onRejected);

    return self;
  };

  return { from: (table: string) => chain(table), __inserts: inserts };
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
  ...over,
});

let client: Client;

function useTasks(tasks: Row[]) {
  client = buildClient(tasks);
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  key.keyOwnerWorkerId = OWNER_ID;
  key.keyOwnerRole = 'owner';
});

describe('add_comment', () => {
  it('пишет комментарий агента и аудит, но не расходует квоту', async () => {
    useTasks([task()]);

    const result = await addComment({ ...ctx, task_id: 'task-1', body: '  готово  ' });

    expect(result).toMatchObject({
      success: true,
      comment: {
        id: 'comment-1',
        task_id: 'task-1',
        author_type: 'agent',
        body: 'готово',
      },
    });
    expect(client.__inserts[0]).toMatchObject({
      table: 'task_comments',
      row: {
        workspace_id: WS,
        task_id: 'task-1',
        author_id: AGENT_WORKER_ID,
        author_name: 'agent-1',
        author_type: 'agent',
        source: 'mcp',
      },
    });
    expect(vi.mocked(logAgentEvent).mock.calls[0][2]).toBe('add_comment');
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('исполнитель может комментировать чужую задачу; потолок владельца ключа НЕ применяется', async () => {
    key.keyOwnerRole = 'member';
    useTasks([task({ created_by: HUMAN_ID, assigned_to: AGENT_WORKER_ID })]);

    const result = await addComment({ ...ctx, task_id: 'task-1', body: 'вопрос' });

    expect(result.success).toBe(true);
  });

  it('посторонний агент комментировать не может — 403', async () => {
    useTasks([task({ created_by: HUMAN_ID, assigned_to: HUMAN_ID })]);

    await expect(
      addComment({ ...ctx, task_id: 'task-1', body: 'нельзя' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
    expect(client.__inserts).toHaveLength(0);
  });

  it('эскалированная задача комментируется: комментарий не меняет состояние', async () => {
    useTasks([task({ needs_human: true })]);

    const result = await addComment({ ...ctx, task_id: 'task-1', body: 'жду решения' });

    expect(result.success).toBe(true);
  });

  it('пустое тело и превышение 2000 символов — 400 без записи', async () => {
    useTasks([task()]);

    await expect(
      addComment({ ...ctx, task_id: 'task-1', body: '   ' }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    await expect(
      addComment({ ...ctx, task_id: 'task-1', body: 'a'.repeat(2001) }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expect(client.__inserts).toHaveLength(0);
  });

  it('задача чужой доски — 404', async () => {
    useTasks([task({ workspace_id: 'ws-2' })]);

    await expect(
      addComment({ ...ctx, task_id: 'task-1', body: 'x' }),
    ).rejects.toMatchObject({ code: 404, type: 'task_not_found' });
  });
});

describe('get_agent_status', () => {
  it('возвращает оба счётчика квоты и списки учитываемых инструментов', async () => {
    const result = await getAgentStatus(ctx);
    if (!result.success) throw new Error('expected success');

    expect(result).toMatchObject({
      agent_name: 'agent-1',
      quota: {
        work: { used: 7, max: 100, remaining: 93 },
        board: { used: 160, max: 500, remaining: 340 },
        resets_at: '2026-12-11T00:00:00.000Z',
      },
    });
    expect(result.counted_tools.work).toContain('create_task');
    expect(result.counted_tools.work).toContain('create_tasks');
    expect(result.counted_tools.work).toContain('move_task');
    expect(result.counted_tools.board).toContain('update_tasks');
    expect(result.counted_tools.board).toContain('add_relation');
    expect(result.counted_tools.board).toContain('remove_relation');
    // Комментарий не меняет состояние задачи — квоту не расходует.
    expect(result.counted_tools.work).not.toContain('add_comment');
    expect(result.counted_tools.board).not.toContain('add_comment');
    // Рабочие инструменты не должны попадать в досковый счётчик и наоборот.
    expect(result.counted_tools.work).not.toContain('update_task');
    expect(result.counted_tools.board).not.toContain('create_task');
    expect(readAgentQuota).toHaveBeenCalledWith(WS, 'agent-1');
  });

  it('исчерпанный счётчик виден как remaining = 0, второй при этом цел', async () => {
    vi.mocked(readAgentQuota).mockResolvedValueOnce({
      success: false,
      used: 100,
      max: 100,
      remaining: 0,
      kind: 'work',
      resets_at: '2026-12-11T00:00:00.000Z',
      work: { used: 100, max: 100, remaining: 0 },
      board: { used: 12, max: 500, remaining: 488 },
    });

    const result = await getAgentStatus(ctx);
    if (!result.success) throw new Error('expected success');

    expect(result.quota.work).toMatchObject({ remaining: 0, used: 100 });
    expect(result.quota.board).toMatchObject({ remaining: 488 });
  });
});
