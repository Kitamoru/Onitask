/**
 * undo — отмена последнего действия агента.
 *
 * Мокается только БД и аудит: гард «следов человека», каскад, CAS по version и
 * правила восстановления выполняются реально. Тесты проверяют поведение:
 * отключение любого гарда роняет их.
 *
 * Фейковый клиент эмулирует то, что делает Postgres: фильтры eq/is/in/or,
 * UPDATE с триггером bump_task_version (+1 на каждую запись), удаление строк и
 * ON DELETE CASCADE для подзадач и вложений.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HUMAN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WS = 'ws-1';
const OTHER_WS = 'ws-2';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  checkAndDecrementQuota: vi.fn(async () => {}),
  checkTaskCreationRateLimit: vi.fn(async () => {}),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
  getTaskById: vi.fn(async () => null),
}));

import { undo } from '@core/domain/agent/undo';
import { getSupabaseClient, logAgentEvent } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;
type Db = Record<string, Row[]>;

const emptyDb = (): Db => ({
  tasks: [],
  agent_events: [],
  task_relations: [],
  task_comments: [],
  task_attachments: [],
  task_column_history: [],
  assignment_history: [],
});

function buildClient(db: Db) {
  const state = {
    removedStoragePaths: [] as string[][],
    // Хук «запись случилась между чтением и UPDATE» — гонка для CAS.
    beforeUpdate: [] as Array<() => void>,
  };

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let isDelete = false;
    let patch: Row | null = null;
    let selectAfterUpdate = false;

    const self: Record<string, unknown> = {};
    const rows = () => (db[table] ??= []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    // ON DELETE CASCADE: подзадачи (транзитивно), строки вложений и события
    // агента уходят вместе с задачей.
    const cascadeFromTasks = (seedIds: string[]) => {
      const removed = new Set(seedIds);
      let grew = true;
      while (grew) {
        grew = false;
        for (const row of db.tasks ?? []) {
          const id = row.id as string;
          if (!removed.has(id) && removed.has(row.parent_task_id as string)) {
            removed.add(id);
            grew = true;
          }
        }
      }
      db.tasks = (db.tasks ?? []).filter((row) => !removed.has(row.id as string));
      db.task_attachments = (db.task_attachments ?? []).filter(
        (row) => !removed.has(row.task_id as string),
      );
      db.agent_events = (db.agent_events ?? []).filter(
        (row) => row.task_id == null || !removed.has(row.task_id as string),
      );
    };

    const resolve = () => {
      if (isDelete) {
        const found = matches();
        if (table === 'tasks') {
          cascadeFromTasks(found.map((row) => row.id as string));
          return { data: found, error: null };
        }
        db[table] = rows().filter((row) => !filters.every((f) => f(row)));
        return { data: found, error: null };
      }

      if (patch) {
        for (const hook of state.beforeUpdate) hook();
        const targets = matches();
        for (const row of targets) {
          Object.assign(row, patch);
          // trg_bump_task_version: NEW.version := OLD.version + 1
          if (table === 'tasks' && typeof row.version === 'number') {
            row.version = (row.version as number) + 1;
          }
        }
        return {
          data: selectAfterUpdate ? targets.map((row) => ({ id: row.id })) : null,
          error: null,
        };
      }

      return { data: matches(), error: null };
    };

    self.select = (_cols?: string) => {
      if (patch) selectAfterUpdate = true;
      return self;
    };
    self.update = (values: Row) => {
      patch = values;
      return self;
    };
    self.delete = () => {
      isDelete = true;
      return self;
    };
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
    self.or = (expression: string) => {
      const predicates = expression.split(',').map((part) => {
        const [column, op, ...rest] = part.trim().split('.');
        if (op !== 'eq') throw new Error(`unsupported or() operator: ${part}`);
        const value = rest.join('.');
        return (row: Row) => String(row[column]) === value;
      });
      filters.push((row) => predicates.some((predicate) => predicate(row)));
      return self;
    };
    self.maybeSingle = async () => ({ data: matches()[0] ?? null, error: null });
    self.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(resolve()).then(onFulfilled, onRejected);

    return self;
  };

  return {
    from: (table: string) => chain(table),
    storage: {
      from: (_bucket: string) => ({
        remove: async (paths: string[]) => {
          state.removedStoragePaths.push(paths);
          return { data: paths, error: null };
        },
      }),
    },
    __state: state,
    __db: db,
  };
}

type FakeClient = ReturnType<typeof buildClient>;

let db: Db;

function useDb(seed: Partial<Db> = {}): FakeClient {
  db = { ...emptyDb(), ...seed } as Db;
  const client = buildClient(db);
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return client;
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

const task = (over: Row = {}): Row => ({
  id: 'task-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: AGENT_WORKER_ID,
  assigned_to: null,
  column: 'in_progress',
  version: 4,
  needs_human: false,
  title: 'Agent task',
  ...over,
});

const event = (over: Row = {}): Row => ({
  id: 'evt-1',
  workspace_id: WS,
  agent_name: 'agent-1',
  task_id: 'task-1',
  tool: 'move_task',
  is_undone: false,
  created_at: new Date().toISOString(),
  metadata: {},
  state_before: { column: 'backlog', assigned_to: null, is_inbox: false, version: 3 },
  ...over,
});

const call = (eventId = 'evt-1') => undo({ ...ctx, event_id: eventId });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('undo — удаляющие ветки (create_task / create_subtask)', () => {
  it('чужой комментарий блокирует отмену создания — задача остаётся', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ tool: 'create_task', state_before: { title: 'Agent task' } })],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'task-1',
          author_id: HUMAN_ID,
          deleted_at: null,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject({
      code: 409,
      type: 'task_has_human_activity',
    });
    expect(db.tasks).toHaveLength(1);
    expect(db.agent_events[0].is_undone).toBe(false);
  });

  it('вложение человека блокирует отмену создания', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ tool: 'create_subtask', state_before: { title: 'Sub' } })],
      task_attachments: [
        {
          id: 'att-1',
          workspace_id: WS,
          task_id: 'task-1',
          storage_path: 'p1',
          uploaded_by: HUMAN_ID,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject({
      code: 409,
      type: 'task_has_human_activity',
    });
    expect(db.tasks).toHaveLength(1);
  });

  it('свои следы агента не блокируют: каскад уносит связи, историю и объекты вложений', async () => {
    const client = useDb({
      tasks: [
        task(),
        {
          id: 'sub-1',
          workspace_id: WS,
          parent_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
      agent_events: [event({ tool: 'create_task', state_before: { title: 'Agent task' } })],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-0',
          to_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'task-1',
          author_id: AGENT_WORKER_ID,
          deleted_at: null,
        },
      ],
      task_attachments: [
        {
          id: 'att-1',
          workspace_id: WS,
          task_id: 'task-1',
          storage_path: 'p1',
          uploaded_by: AGENT_WORKER_ID,
        },
      ],
      task_column_history: [{ id: 'h-1', workspace_id: WS, task_id: 'task-1' }],
      assignment_history: [{ id: 'a-1', workspace_id: WS, task_id: 'task-1' }],
    });

    const result = await call();

    expect(result).toMatchObject({ success: true, restored: true });
    expect(db.tasks).toHaveLength(0);
    expect(db.task_relations).toHaveLength(0);
    expect(db.task_column_history).toHaveLength(0);
    expect(db.assignment_history).toHaveLength(0);
    expect(client.__state.removedStoragePaths.flat()).toContain('p1');
  });

  it('аудит отмены пишется с task_id = null (FK ON DELETE CASCADE унёс бы событие)', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ tool: 'create_task', state_before: { title: 'Agent task' } })],
    });

    await call();

    const [, , tool, taskId, , metadata] = vi.mocked(logAgentEvent).mock.calls[0];
    expect(tool).toBe('undo');
    expect(taskId).toBeNull();
    expect(metadata).toMatchObject({ original_tool: 'create_task' });
  });
});

describe('undo — восстанавливающие ветки', () => {
  it('move_task: возвращает колонку и исполнителя, событие помечается', async () => {
    useDb({
      tasks: [task({ column: 'in_progress', assigned_to: AGENT_WORKER_ID })],
      agent_events: [event()],
    });

    const result = await call();

    expect(result).toMatchObject({ success: true, restored: true });
    expect(db.tasks[0]).toMatchObject({ column: 'backlog', assigned_to: null });
    expect(db.agent_events[0].is_undone).toBe(true);
  });

  it('задача изменилась после события — 409, чужая правка не затирается', async () => {
    useDb({
      // state_before.version = 3 → сразу после события было бы 4; человек успел
      // поправить задачу дважды.
      tasks: [task({ column: 'done', version: 6 })],
      agent_events: [event()],
    });

    await expect(call()).rejects.toMatchObject({ code: 409, type: 'version_conflict' });
    expect(db.tasks[0]).toMatchObject({ column: 'done', version: 6 });
    expect(db.agent_events[0].is_undone).toBe(false);
  });

  it('гонка между чтением и записью ловится CAS — 409, задача не затёрта', async () => {
    const client = useDb({
      tasks: [task({ version: 4 })],
      agent_events: [event()],
    });
    client.__state.beforeUpdate.push(() => {
      // Человек правит задачу после нашего чтения версии.
      const row = db.tasks[0];
      row.version = (row.version as number) + 1;
      row.title = 'Human edit';
    });

    await expect(call()).rejects.toMatchObject({ code: 409, type: 'version_conflict' });
    expect(db.tasks[0].title).toBe('Human edit');
    expect(db.tasks[0].column).toBe('in_progress');
    expect(db.agent_events[0].is_undone).toBe(false);
  });

  it('update_task: восстанавливаются только поля из state_before', async () => {
    useDb({
      tasks: [task({ title: 'New title', priority: 'high' })],
      agent_events: [
        event({
          tool: 'update_task',
          state_before: { title: 'Old title', priority: 'low', version: 3 },
        }),
      ],
    });

    const result = await call();

    expect(result).toMatchObject({ restored: true });
    expect(db.tasks[0]).toMatchObject({ title: 'Old title', priority: 'low' });
  });

  it('handoff_task: возвращает колонку, в которую задачу перенёс handoff', async () => {
    useDb({
      tasks: [task({ column: 'review', handoff_to: 'agent-2' })],
      agent_events: [
        event({
          tool: 'handoff_task',
          state_before: {
            handoff_to: null,
            handoff_notes: null,
            column: 'backlog',
            version: 3,
          },
        }),
      ],
    });

    await call();

    expect(db.tasks[0]).toMatchObject({ column: 'backlog', handoff_to: null });
  });

  it('задачи уже нет — идемпотентный успех без восстановления', async () => {
    useDb({
      tasks: [],
      agent_events: [event({ tool: 'move_task' })],
    });

    const result = await call();

    expect(result).toMatchObject({ success: true, restored: false });
    expect(db.agent_events[0].is_undone).toBe(true);
  });

  it('повторная отмена того же события ничего не делает', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ is_undone: true })],
    });

    const result = await call();

    expect(result).toMatchObject({ success: true, restored: false });
    expect(db.tasks[0].column).toBe('in_progress');
  });

  it('неподдерживаемый инструмент — invalid_params', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ tool: 'add_comment', state_before: { body: 'x' } })],
    });

    await expect(call()).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });
});

describe('undo — границы', () => {
  it('событие чужой доски не находится', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ workspace_id: OTHER_WS })],
    });

    await expect(call()).rejects.toMatchObject({ code: 500, type: 'internal_error' });
    expect(db.tasks[0].column).toBe('in_progress');
  });

  it('событие чужого агента не находится', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ agent_name: 'agent-2' })],
    });

    await expect(call()).rejects.toMatchObject({ code: 500, type: 'internal_error' });
    expect(db.tasks[0].column).toBe('in_progress');
  });

  it('окно 5 минут истекло — 410', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ created_at: new Date(Date.now() - 6 * 60_000).toISOString() })],
    });

    await expect(call()).rejects.toMatchObject({
      code: 410,
      type: 'undo_window_expired',
    });
  });

  it('без state_before отменить нельзя — invalid_params', async () => {
    useDb({
      tasks: [task()],
      agent_events: [event({ state_before: null, metadata: {} })],
    });

    await expect(call()).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });

  it('event_id обязателен', async () => {
    useDb({ tasks: [task()], agent_events: [event()] });

    await expect(call('')).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });
});


