/**
 * complete_subtask (SUB-01, миграция 164) + запрет move_task → done по подзадаче.
 *
 * Что именно ловится:
 *  · подзадача не может быть закрыта без результата (пустой/пробельный result);
 *  · результат и перевод в done пишутся ОДНИМ UPDATE — «закрытая подзадача без
 *    результата» невозможна, а автор результата — агент, а не ложный
 *    «Исполнитель» (metadata.subtask_result_author);
 *  · подзадачу с исполнителем-человеком агент не закрывает;
 *  · чужую подзадачу агент не закрывает;
 *  · move_task по подзадаче в done запрещён (обход обязательного результата),
 *    причём запрещённый вызов НЕ списывает квоту.
 *
 * Мокается только БД, квота и аудит — правила прав и гварды выполняются реально.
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
}));

import { completeSubtask } from '@core/domain/agent/completeSubtask';
import { moveTask } from '@core/domain/agent/moveTask';
import {
  getSupabaseClient,
  checkAndDecrementQuota,
} from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

function buildClient(rows: Row[]) {
  const state = { updates: [] as Row[] };

  const chain = (table: string) => {
    const filters: Record<string, unknown> = {};
    let mode: 'select' | 'update' = 'select';
    let patch: Row = {};
    const self: Record<string, unknown> = {};

    const rowsFor = () =>
      table === 'tasks'
        ? rows.filter((row) =>
            Object.entries(filters).every(([col, value]) => row[col] === value),
          )
        : [];

    const resolve = () => {
      if (mode !== 'update') return { data: rowsFor(), error: null };
      const targets = rowsFor();
      for (const row of targets) {
        Object.assign(row, patch);
        // trg_bump_task_version: +1 на любой UPDATE
        if (typeof row.version === 'number') row.version += 1;
      }
      return { data: targets.map((row) => ({ id: row.id })), error: null };
    };

    self.select = () => self;
    self.update = (values: Row) => {
      mode = 'update';
      patch = values;
      state.updates.push(values);
      return self;
    };
    self.eq = (column: string, value: unknown) => {
      filters[column] = value;
      return self;
    };
    self.is = () => self;
    self.order = () => self;
    self.maybeSingle = async () => ({
      data: rowsFor()[0] ?? null,
      error: null,
    });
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

const parentTask = (over: Row = {}): Row => ({
  id: 'parent-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: AGENT_WORKER_ID,
  assigned_to: null,
  column: 'in_progress',
  version: 3,
  needs_human: false,
  reviewer_id: null,
  metadata: {},
  is_inbox: false,
  handoff_to: null,
  handoff_notes: null,
  title: 'Parent',
  description: null,
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: null,
  ...over,
});

const subtask = (over: Row = {}): Row => ({
  id: 'sub-1',
  workspace_id: WS,
  parent_task_id: 'parent-1',
  created_by: AGENT_WORKER_ID,
  assigned_to: null,
  column: 'backlog',
  version: 1,
  needs_human: false,
  reviewer_id: null,
  metadata: {},
  is_inbox: false,
  handoff_to: null,
  handoff_notes: null,
  title: 'Subtask',
  description: null,
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: null,
  ...over,
});

function useClient(rows: Row[]) {
  const client = buildClient(rows);
  vi.mocked(getSupabaseClient).mockReturnValue(client);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  key.keyOwnerWorkerId = OWNER_ID;
  key.keyOwnerRole = 'owner';
});

describe('complete_subtask', () => {
  it('закрывает свою подзадачу: результат + автор-агент одним UPDATE', async () => {
    const client = useClient([parentTask(), subtask()]);

    const result = await completeSubtask({
      ...ctx,
      task_id: 'sub-1',
      version: 1,
      result: '  Сделано: отчёт собран  ',
    });

    expect(result.success).toBe(true);
    expect(client.__state.updates).toHaveLength(1);
    expect(client.__state.updates[0]).toMatchObject({
      column: 'done',
      metadata: {
        subtask_result: 'Сделано: отчёт собран',
        subtask_result_author: AGENT_WORKER_ID,
      },
    });
  });

  it('пустой результат — 400, подзадача не закрывается', async () => {
    const client = useClient([parentTask(), subtask()]);

    await expect(
      completeSubtask({ ...ctx, task_id: 'sub-1', version: 1, result: '   ' }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('подзадача с исполнителем-человеком — 409, агент её не закрывает', async () => {
    const client = useClient([parentTask(), subtask({ assigned_to: HUMAN_ID })]);

    await expect(
      completeSubtask({ ...ctx, task_id: 'sub-1', version: 1, result: 'готово' }),
    ).rejects.toMatchObject({ code: 409, type: 'subtask_assigned_to_human' });

    expect(client.__state.updates).toHaveLength(0);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('чужую подзадачу агент не закрывает — 403', async () => {
    const client = useClient([parentTask(), subtask({ created_by: HUMAN_ID })]);

    await expect(
      completeSubtask({ ...ctx, task_id: 'sub-1', version: 1, result: 'готово' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('самостоятельная задача — 400 (это не подзадача)', async () => {
    const client = useClient([parentTask()]);

    await expect(
      completeSubtask({
        ...ctx,
        task_id: 'parent-1',
        version: 3,
        result: 'готово',
      }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('эскалированная подзадача заморожена', async () => {
    const client = useClient([parentTask(), subtask({ needs_human: true })]);

    await expect(
      completeSubtask({ ...ctx, task_id: 'sub-1', version: 1, result: 'готово' }),
    ).rejects.toMatchObject({ code: 409, type: 'task_escalated' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('уже закрытая подзадача — 409', async () => {
    const client = useClient([parentTask(), subtask({ column: 'done' })]);

    await expect(
      completeSubtask({ ...ctx, task_id: 'sub-1', version: 1, result: 'готово' }),
    ).rejects.toMatchObject({ code: 409, type: 'subtask_already_done' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('устаревшая версия — 409 version_conflict', async () => {
    const client = useClient([parentTask(), subtask()]);

    await expect(
      completeSubtask({ ...ctx, task_id: 'sub-1', version: 99, result: 'готово' }),
    ).rejects.toMatchObject({ code: 409, type: 'version_conflict' });

    // UPDATE был отправлен, но не применился: строка не тронута.
    expect(client.__state.updates).toHaveLength(1);
  });
});

describe('move_task по подзадаче', () => {
  it('подзадачу нельзя перевести в done — только complete_subtask', async () => {
    const client = useClient([parentTask(), subtask()]);

    await expect(
      moveTask({ ...ctx, task_id: 'sub-1', target_column: 'done', version: 1 }),
    ).rejects.toMatchObject({ code: 409, type: 'subtask_completion_required' });

    expect(client.__state.updates).toHaveLength(0);
    // Запрещённый вызов не должен списывать квоту.
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('в review подзадачу двигать по-прежнему можно', async () => {
    const client = useClient([parentTask(), subtask()]);

    const result = await moveTask({
      ...ctx,
      task_id: 'sub-1',
      target_column: 'review',
      version: 1,
    });

    expect(result.success).toBe(true);
    expect(client.__state.updates[0]).toMatchObject({ column: 'review' });
  });
});
