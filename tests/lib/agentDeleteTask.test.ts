/**
 * delete_task — необратимое удаление задачи агентом.
 *
 * Мокается только БД, квота и аудит: правило прав (canDelete), каскад и гард
 * «следов человека» выполняются реально. Тесты проверяют поведение, а не текст
 * исходников: отключение любого гарда роняет их.
 *
 * Фейковый клиент эмулирует то, что делает Postgres: фильтры eq/is/in/or,
 * count+head, удаление строк и ON DELETE CASCADE для подзадач и вложений.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HUMAN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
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

import { deleteTask } from '@core/domain/agent/deleteTask';
import { deleteTaskCascade } from '@core/shared/taskCascade';
import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
  getTaskById,
} from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;
type Db = Record<string, Row[]>;

const emptyDb = (): Db => ({
  tasks: [],
  task_relations: [],
  task_comments: [],
  task_attachments: [],
  task_column_history: [],
  assignment_history: [],
});

function buildClient(db: Db) {
  const state = { removedStoragePaths: [] as string[][] };

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let selectOpts: { count?: string; head?: boolean } | undefined;
    let isDelete = false;

    const self: Record<string, unknown> = {};
    const rows = () => (db[table] ??= []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    // ON DELETE CASCADE: подзадачи (транзитивно) и строки вложений уходят
    // вместе с задачей.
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
    };

    const resolve = () => {
      const found = matches();

      if (isDelete) {
        if (table === 'tasks') {
          cascadeFromTasks(found.map((row) => row.id as string));
          return { data: found, error: null };
        }
        db[table] = rows().filter((row) => !filters.every((f) => f(row)));
        return { data: found, error: null };
      }

      if (selectOpts?.head) {
        return { data: null, count: found.length, error: null };
      }
      return { data: found, error: null };
    };

    self.select = (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      selectOpts = opts;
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

function useDb(seed: Partial<Db> = {}) {
  db = { ...emptyDb(), ...seed } as Db;
  const client = buildClient(db);
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  vi.mocked(getTaskById).mockImplementation(
    async (_ws: string, id: string) =>
      (db.tasks.find((row) => row.id === id) ?? null) as never,
  );
  return client;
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

const call = (over: Partial<{ task_id: string; version: number }> = {}) =>
  deleteTask({ ...ctx, task_id: 'task-1', version: 3, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  key.keyOwnerWorkerId = OWNER_ID;
  key.keyOwnerRole = 'owner';
});

describe('delete_task — права', () => {
  it('агент-автор удаляет свою задачу; каскад уносит связи и историю', async () => {
    useDb({
      tasks: [task()],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-0',
          to_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
      task_column_history: [{ id: 'h-1', workspace_id: WS, task_id: 'task-1' }],
      assignment_history: [{ id: 'a-1', workspace_id: WS, task_id: 'task-1' }],
    });

    const result = await call();

    expect(result.success).toBe(true);
    expect(db.tasks).toHaveLength(0);
    expect(db.task_relations).toHaveLength(0);
    expect(db.task_column_history).toHaveLength(0);
    expect(db.assignment_history).toHaveLength(0);
    expect(checkAndDecrementQuota).toHaveBeenCalledTimes(1);
  });

  it('аудит пишется с task_id = null (FK ON DELETE CASCADE унёс бы событие)', async () => {
    useDb({ tasks: [task()] });

    await call();

    expect(logAgentEvent).toHaveBeenCalledTimes(1);
    const [, , tool, taskId, , metadata, stateBefore] = vi.mocked(logAgentEvent)
      .mock.calls[0];
    expect(tool).toBe('delete_task');
    expect(taskId).toBeNull();
    expect(metadata).toMatchObject({ deleted_task_id: 'task-1', version: 3 });
    expect(stateBefore).toMatchObject({ id: 'task-1', title: 'Agent task' });
  });

  it('не автор — 403, задача и квота не тронуты', async () => {
    useDb({ tasks: [task({ created_by: HUMAN_ID, assigned_to: AGENT_WORKER_ID })] });

    await expect(call()).rejects.toMatchObject({
      code: 403,
      type: 'task_forbidden',
    });
    expect(db.tasks).toHaveLength(1);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('владелец ключа — со-автор задачи агента: member может удалять', async () => {
    key.keyOwnerRole = 'member';
    useDb({ tasks: [task()] });

    const result = await call();

    expect(result.success).toBe(true);
  });

  it('владелец ключа не автор чужой задачи — 403', async () => {
    key.keyOwnerRole = 'member';
    useDb({ tasks: [task({ created_by: HUMAN_ID })] });

    await expect(call()).rejects.toMatchObject({
      code: 403,
      type: 'task_forbidden',
    });
    expect(db.tasks).toHaveLength(1);
  });

  it('ключ без активного владельца-человека — 403 (fail-closed)', async () => {
    key.keyOwnerWorkerId = null;
    key.keyOwnerRole = null;
    useDb({ tasks: [task()] });

    await expect(call()).rejects.toMatchObject({
      code: 403,
      type: 'task_forbidden',
    });
    expect(db.tasks).toHaveLength(1);
  });

  it('чужая доска — 404, без подтверждения существования', async () => {
    useDb({ tasks: [task({ workspace_id: OTHER_WS })] });

    await expect(call()).rejects.toMatchObject({
      code: 404,
      type: 'task_not_found',
    });
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('эскалированная задача заморожена — 409', async () => {
    useDb({ tasks: [task({ needs_human: true })] });

    await expect(call()).rejects.toMatchObject({
      code: 409,
      type: 'task_escalated',
    });
    expect(db.tasks).toHaveLength(1);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('version не совпал — 409 version_conflict', async () => {
    useDb({ tasks: [task({ version: 7 })] });

    await expect(call()).rejects.toMatchObject({
      code: 409,
      type: 'version_conflict',
    });
    expect(db.tasks).toHaveLength(1);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('параметры валидируются до похода в БД', async () => {
    useDb({ tasks: [task()] });

    await expect(call({ version: '3' as never })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    await expect(call({ task_id: '' })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });
});

describe('delete_task — следы человека', () => {
  const humanActivity = { code: 409, type: 'task_has_human_activity' };

  it('комментарий на задаче блокирует удаление', async () => {
    useDb({
      tasks: [task()],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'task-1',
          deleted_at: null,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(1);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('удалённый комментарий не блокирует удаление', async () => {
    useDb({
      tasks: [task()],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'task-1',
          deleted_at: '2026-12-09T00:00:00Z',
        },
      ],
    });

    const result = await call();

    expect(result.success).toBe(true);
  });

  it('вложение на самой задаче блокирует удаление', async () => {
    useDb({
      tasks: [task()],
      task_attachments: [
        { id: 'att-1', workspace_id: WS, task_id: 'task-1', storage_path: 'p1' },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(1);
  });

  it('вложение на подзадаче агента блокирует удаление родителя', async () => {
    useDb({
      tasks: [
        task(),
        {
          id: 'sub-1',
          workspace_id: WS,
          parent_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
      task_attachments: [
        {
          id: 'att-1',
          workspace_id: WS,
          task_id: 'sub-1',
          storage_path: 'p1',
          uploaded_by: HUMAN_ID,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(2);
  });

  it('подзадача человека блокирует удаление; своя — уходит каскадом', async () => {
    useDb({
      tasks: [
        task(),
        {
          id: 'sub-1',
          workspace_id: WS,
          parent_task_id: 'task-1',
          created_by: HUMAN_ID,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(2);

    useDb({
      tasks: [
        task(),
        {
          id: 'sub-1',
          workspace_id: WS,
          parent_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
    });

    const result = await call();

    expect(result.success).toBe(true);
    expect(result).toMatchObject({ deleted_subtask_ids: ['sub-1'] });
    expect(db.tasks).toHaveLength(0);
  });

  it('связь, созданная не агентом, блокирует удаление', async () => {
    useDb({
      tasks: [task()],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-0',
          to_task_id: 'task-1',
          created_by: HUMAN_ID,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.task_relations).toHaveLength(1);
    expect(db.tasks).toHaveLength(1);
  });

  it('связь без авторства (created_by = null) блокирует удаление — fail-closed', async () => {
    useDb({
      tasks: [task()],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-1',
          to_task_id: 'task-0',
          created_by: null,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.task_relations).toHaveLength(1);
  });

  it('связь самого агента уходит вместе с задачей', async () => {
    useDb({
      tasks: [
        task(),
        { id: 'task-0', workspace_id: WS, parent_task_id: null, created_by: AGENT_WORKER_ID },
      ],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-0',
          to_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
    });

    const result = await call();

    expect(result).toMatchObject({ deleted_relation_ids: ['rel-1'] });
    expect(db.task_relations).toHaveLength(0);
  });
});

describe('delete_task — авторство следов (миграция 157)', () => {
  const humanActivity = { code: 409, type: 'task_has_human_activity' };

  it('собственный комментарий агента не блокирует удаление', async () => {
    useDb({
      tasks: [task()],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'task-1',
          author_id: AGENT_WORKER_ID,
          deleted_at: null,
        },
      ],
    });

    const result = await call();

    expect(result.success).toBe(true);
    expect(db.tasks).toHaveLength(0);
  });

  it('комментарий человека блокирует удаление', async () => {
    useDb({
      tasks: [task()],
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

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(1);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('комментарий без авторства (NULL) блокирует удаление — fail-closed', async () => {
    useDb({
      tasks: [task()],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'task-1',
          author_id: null,
          deleted_at: null,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(1);
  });

  it('комментарий человека на подзадаче агента блокирует удаление родителя', async () => {
    useDb({
      tasks: [
        task(),
        {
          id: 'sub-1',
          workspace_id: WS,
          parent_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
      task_comments: [
        {
          id: 'c-1',
          workspace_id: WS,
          task_id: 'sub-1',
          author_id: HUMAN_ID,
          deleted_at: null,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(2);
  });

  it('собственное вложение агента не блокирует удаление', async () => {
    useDb({
      tasks: [task()],
      task_attachments: [
        {
          id: 'att-1',
          workspace_id: WS,
          task_id: 'task-1',
          storage_path: 'p1',
          uploaded_by: AGENT_WORKER_ID,
        },
      ],
    });

    const result = await call();

    expect(result.success).toBe(true);
    expect(db.tasks).toHaveLength(0);
  });

  it('вложение человека блокирует удаление', async () => {
    useDb({
      tasks: [task()],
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

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(1);
  });

  it('вложение без авторства (NULL) блокирует удаление — fail-closed', async () => {
    useDb({
      tasks: [task()],
      task_attachments: [
        {
          id: 'att-1',
          workspace_id: WS,
          task_id: 'task-1',
          storage_path: 'p1',
          uploaded_by: null,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.tasks).toHaveLength(1);
  });

  it('связь агента со второй задачей ЧЕЛОВЕКА блокирует удаление (A4)', async () => {
    useDb({
      tasks: [
        task(),
        { id: 'task-0', workspace_id: WS, parent_task_id: null, created_by: HUMAN_ID },
      ],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-0',
          to_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
      ],
    });

    await expect(call()).rejects.toMatchObject(humanActivity);
    expect(db.task_relations).toHaveLength(1);
    expect(db.tasks).toHaveLength(2);
  });
});

describe('deleteTaskCascade — общий каскад UI и агента', () => {
  it('удаляет задачу, связи, историю и объекты вложений (включая подзадачи)', async () => {
    const fake = useDb({
      tasks: [
        task(),
        {
          id: 'sub-1',
          workspace_id: WS,
          parent_task_id: 'task-1',
          created_by: AGENT_WORKER_ID,
        },
        { id: 'task-2', workspace_id: WS, parent_task_id: null, created_by: HUMAN_ID },
      ],
      task_relations: [
        { id: 'rel-1', workspace_id: WS, from_task_id: 'task-1', to_task_id: 'task-2' },
        { id: 'rel-2', workspace_id: WS, from_task_id: 'task-2', to_task_id: 'task-2' },
      ],
      task_column_history: [
        { id: 'h-1', workspace_id: WS, task_id: 'task-1' },
        { id: 'h-2', workspace_id: WS, task_id: 'task-2' },
      ],
      assignment_history: [{ id: 'a-1', workspace_id: WS, task_id: 'task-1' }],
      task_attachments: [
        { id: 'att-1', workspace_id: WS, task_id: 'task-1', storage_path: 'own/file' },
        { id: 'att-2', workspace_id: WS, task_id: 'sub-1', storage_path: 'sub/file' },
        { id: 'att-3', workspace_id: WS, task_id: 'task-2', storage_path: 'other/file' },
      ],
    });

    const result = await deleteTaskCascade(fake as never, 'task-1');

    expect(result.error).toBeNull();
    expect(result.subtaskIds).toEqual(['sub-1']);
    expect(result.relationIds).toEqual(['rel-1']);
    expect(fake.__state.removedStoragePaths).toEqual([['own/file', 'sub/file']]);

    expect(db.tasks.map((row) => row.id)).toEqual(['task-2']);
    expect(db.task_relations.map((row) => row.id)).toEqual(['rel-2']);
    expect(db.task_column_history.map((row) => row.id)).toEqual(['h-2']);
    expect(db.assignment_history).toHaveLength(0);
    expect(db.task_attachments.map((row) => row.id)).toEqual(['att-3']);
  });
});
