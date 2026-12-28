/**
 * ONIT-93: пакетные MCP-инструменты create_tasks / update_tasks /
 * get_subtasks(task_ids). Мокаются только БД, квота/аудит/rate-limit:
 * валидация, права, CAS, temp_key-зависимости и частичный успех выполняются
 * реально. Фейковый клиент поддерживает SELECT/INSERT/UPDATE/RPC.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/mcpAuth')>();
  return {
    ...actual,
    getSupabaseClient: vi.fn(),
    checkAndDecrementQuota: vi.fn(async () => {}),
    checkTaskCreationRateLimit: vi.fn(async () => {}),
    logAgentEvent: vi.fn(async () => {}),
    resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
    getTaskById: vi.fn(async () => null),
  };
});

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  checkTaskCreationRateLimit,
  logAgentEvent,
} from '@core/shared/mcpAuth';
import { createTasks } from '@core/domain/agent/createTasks';
import { updateTasks } from '@core/domain/agent/updateTasks';
import { getSubtasks } from '@core/domain/agent/getSubtasks';

type Row = Record<string, any>;
type Db = Record<string, Row[]>;

function buildClient(db: Db) {
  let idCounter = 0;
  let taskNumberCounter = 100;
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Row = {};
    let selectOpts: { count?: string; head?: boolean } | undefined;
    let orderBy: { column: string; ascending: boolean } | null = null;

    const self: Record<string, any> = {};
    const rows = () => (db[table] ??= []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    const applyUpdate = () => {
      const matched = matches();
      for (const row of matched) {
        Object.assign(row, payload);
        row.version = Number(row.version ?? 0) + 1;
      }
      return matched;
    };

    const resolve = () => {
      if (mode === 'update') {
        const matched = applyUpdate();
        return { data: matched.map((r) => ({ id: r.id })), error: null };
      }
      if (mode === 'delete') {
        const matched = matches();
        db[table] = rows().filter((row) => !filters.every((f) => f(row)));
        return { data: matched, error: null };
      }
      if (mode === 'insert') {
        const row: Row = {
          id: payload.id ?? `${table}-new-${++idCounter}`,
          created_at: '2026-12-28T10:00:00.000Z',
          updated_at: '2026-12-28T10:00:00.000Z',
          version: 1,
          ...payload,
        };
        rows().push(row);
        return { data: row, error: null };
      }
      if (selectOpts?.head) {
        return { data: null, count: matches().length, error: null };
      }
      let result = matches();
      if (orderBy) {
        const { column, ascending } = orderBy;
        result = [...result].sort((a, b) => {
          const av = a[column] ?? 0;
          const bv = b[column] ?? 0;
          return (av > bv ? 1 : av < bv ? -1 : 0) * (ascending ? 1 : -1);
        });
      }
      return { data: result, error: null };
    };

    self.select = (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      selectOpts = opts;
      return self;
    };
    self.insert = (values: Row) => {
      mode = 'insert';
      payload = values;
      return self;
    };
    self.update = (values: Row) => {
      mode = 'update';
      payload = values;
      return self;
    };
    self.delete = () => {
      mode = 'delete';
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
      const preds = expression.split(',').map((part) => {
        const [column, op, ...rest] = part.trim().split('.');
        if (op !== 'eq') throw new Error('unsupported or(): ' + part);
        const value = rest.join('.');
        return (row: Row) => String(row[column]) === value;
      });
      filters.push((row) => preds.some((pred) => pred(row)));
      return self;
    };
    self.order = (column: string, opts?: { ascending?: boolean }) => {
      orderBy = { column, ascending: opts?.ascending !== false };
      return self;
    };
    self.limit = () => self;
    self.maybeSingle = async () => {
      const result = resolve();
      return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: null };
    };
    self.single = async () => {
      const result = resolve();
      return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: null };
    };
    self.then = (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onF, onR);
    return self;
  };

  const client = {
    from: (table: string) => chain(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === 'next_task_number') {
        return { data: ++taskNumberCounter, error: null };
      }
      if (name === 'create_task_block_relation') {
        const relation = {
          id: `rel-${rpcCalls.length}`,
          workspace_id: args.p_workspace_id,
          from_task_id: args.p_from_task_id,
          to_task_id: args.p_to_task_id,
          relation_type: 'blocks',
          created_by: args.p_created_by,
        };
        (db.task_relations ??= []).push(relation);
        const child = (db.tasks ?? []).find((t) => t.id === args.p_to_task_id);
        if (child) child.is_blocked = true;
        return { data: relation.id, error: null };
      }
      if (name === 'task_full_id') {
        const task = (db.tasks ?? []).find((t) => t.id === args.p_task_id);
        if (!task) return { data: null, error: null };
        if (task.parent_task_id) {
          const parent = (db.tasks ?? []).find((t) => t.id === task.parent_task_id);
          return { data: `ONIT-${parent?.task_number ?? 0}-SUB-${task.subtask_index ?? 0}`, error: null };
        }
        return { data: `ONIT-${task.task_number ?? 0}`, error: null };
      }
      return { data: null, error: null };
    },
    __rpcCalls: rpcCalls,
  };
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

const seededTask = (over: Row = {}): Row => ({
  id: 'task-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: AGENT_WORKER_ID,
  assigned_to: null,
  column: 'backlog',
  version: 1,
  needs_human: false,
  escalation_reason: null,
  reviewer_id: null,
  metadata: {},
  title: 'Seed task',
  description: null,
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: 2,
  is_blocked: false,
  is_inbox: false,
  ...over,
});

type Client = ReturnType<typeof buildClient>;
let client: Client;

function useDb(seed: Partial<Db> = {}) {
  const db: Db = {
    tasks: [],
    workers: [],
    workspaces: [{ id: WS, task_prefix: 'ONIT' }],
    task_relations: [],
    task_executions: [],
    task_comments: [],
    task_attachments: [],
    ...seed,
  };
  client = buildClient(db);
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return db;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('create_tasks', () => {
  it('частичный успех + temp_key-зависимость; квота/лимит/аудит один раз на пакет', async () => {
    const db = useDb();

    const result = await createTasks({
      ...ctx,
      tasks: [
        { temp_key: 'parent', title: 'Родитель', column: 'backlog', priority: 'high' } as never,
        { temp_key: 'child', title: 'Зависимая', column: 'backlog', blocked_by: 'parent' } as never,
        { title: '', column: 'backlog' } as never,
      ],
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    expect(result.created_count).toBe(2);
    expect(result.failed_count).toBe(1);
    expect(result.results).toHaveLength(3);
    expect(result.results[0]).toMatchObject({
      index: 0,
      temp_key: 'parent',
      success: true,
      task: { title: 'Родитель', column: 'backlog' },
    });
    expect(db.tasks.find((t) => t.title === 'Родитель')?.priority).toBe('high');
    expect(result.results[1]).toMatchObject({
      index: 1,
      temp_key: 'child',
      success: true,
      task: { title: 'Зависимая', relation_created: true },
    });
    expect(result.results[2]).toMatchObject({
      index: 2,
      success: false,
      error: { type: 'invalid_params' },
    });

    // temp_key превратился в реальный task_id блокера.
    const parentId = (result.results[0] as any).task.task_id;
    const childId = (result.results[1] as any).task.task_id;
    const relRpc = client.__rpcCalls.find((c) => c.name === 'create_task_block_relation');
    expect(relRpc?.args).toMatchObject({
      p_workspace_id: WS,
      p_from_task_id: parentId,
      p_to_task_id: childId,
      p_created_by: AGENT_WORKER_ID,
    });
    expect(db.tasks).toHaveLength(2);
    expect(db.task_relations).toHaveLength(1);

    expect(checkTaskCreationRateLimit).toHaveBeenCalledTimes(1);
    expect(checkAndDecrementQuota).toHaveBeenCalledTimes(1);
    expect(checkAndDecrementQuota).toHaveBeenCalledWith(WS, 'agent-1', 'work');
    expect(logAgentEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logAgentEvent).mock.calls[0][2]).toBe('create_tasks');
    expect(vi.mocked(logAgentEvent).mock.calls[0][3]).toBeNull();
  });

  it('дубликат temp_key — ошибка пакета до записей и квоты', async () => {
    useDb();
    await expect(
      createTasks({
        ...ctx,
        tasks: [
          { temp_key: 'dup', title: 'A' },
          { temp_key: 'dup', title: 'B' },
        ],
      }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
    expect(logAgentEvent).not.toHaveBeenCalled();
    expect(client.__rpcCalls).toEqual([]);
  });

  it('dry_run показывает превью всех элементов и ничего не пишет/не списывает', async () => {
    const db = useDb();
    const result = await createTasks({
      ...ctx,
      tasks: [
        { temp_key: 'a', title: 'A' },
        { title: 'B', blocked_by: 'a' },
        { title: '' },
      ],
      dry_run: true,
    } as never);

    if (!result.success) throw new Error('expected success');
    expect((result as any).dry_run).toBe(true);
    expect((result as any).preview).toMatchObject({
      action: 'create_tasks',
      would_create_count: 2,
      failed_count: 1,
    });
    const results = (result as any).preview.results;
    expect(results[0]).toMatchObject({
      index: 0,
      success: true,
      preview: { action: 'create_task', task: { title: 'A' } },
    });
    expect(results[1]).toMatchObject({
      index: 1,
      success: true,
      preview: { blocked_by: 'a' },
    });
    expect(results[2]).toMatchObject({ index: 2, success: false });

    expect(checkTaskCreationRateLimit).toHaveBeenCalledTimes(1);
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
    expect(logAgentEvent).not.toHaveBeenCalled();
    expect(client.__rpcCalls).toEqual([]);
    expect(db.tasks).toHaveLength(0);
  });
});

describe('update_tasks', () => {
  it('частичный успех: одна правка проходит, version_conflict и task_not_found не роняют пакет', async () => {
    const db = useDb({
      tasks: [seededTask({ id: 'task-1', version: 7 }), seededTask({ id: 'task-2', version: 3 })],
    });

    const result = await updateTasks({
      ...ctx,
      updates: [
        { task_id: 'task-1', version: 7, title: 'Новое', priority: 'high' },
        { task_id: 'task-2', version: 2, title: 'Конфликт' },
        { task_id: 'missing', version: 1, title: 'Нет задачи' },
      ],
    });

    if (!result.success) throw new Error('expected success');
    expect(result.updated_count).toBe(1);
    expect(result.failed_count).toBe(2);
    expect(result.results[0]).toMatchObject({
      index: 0,
      success: true,
      task_id: 'task-1',
      version: 8,
      updated_fields: ['title', 'priority'],
    });
    expect(result.results[1]).toMatchObject({
      index: 1,
      success: false,
      error: { code: 409, type: 'version_conflict' },
    });
    expect(result.results[2]).toMatchObject({
      index: 2,
      success: false,
      error: { code: 404, type: 'task_not_found' },
    });
    expect(db.tasks.find((t) => t.id === 'task-1')?.title).toBe('Новое');
    expect(db.tasks.find((t) => t.id === 'task-2')?.title).toBe('Seed task');

    expect(checkAndDecrementQuota).toHaveBeenCalledTimes(1);
    expect(checkAndDecrementQuota).toHaveBeenCalledWith(WS, 'agent-1', 'board');
    expect(logAgentEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logAgentEvent).mock.calls[0][2]).toBe('update_tasks');
    expect(vi.mocked(logAgentEvent).mock.calls[0][3]).toBeNull();
  });

  it('dry_run возвращает превью без UPDATE, квоты и аудита', async () => {
    const db = useDb({ tasks: [seededTask({ id: 'task-1', version: 7 })] });

    const result = await updateTasks({
      ...ctx,
      updates: [
        { task_id: 'task-1', version: 7, title: 'Новое' },
        { task_id: 'task-1', version: 6, title: 'Устаревшая версия' },
      ],
      dry_run: true,
    } as never);

    if (!result.success) throw new Error('expected success');
    expect((result as any).dry_run).toBe(true);
    expect((result as any).preview).toMatchObject({
      action: 'update_tasks',
      would_update_count: 1,
      failed_count: 1,
    });
    const results = (result as any).preview.results;
    expect(results[0]).toMatchObject({
      index: 0,
      success: true,
      preview: { action: 'update_task', changes: { title: 'Новое' } },
    });
    expect(results[1]).toMatchObject({
      index: 1,
      success: false,
      error: { code: 409, type: 'version_conflict' },
    });

    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
    expect(logAgentEvent).not.toHaveBeenCalled();
    expect(db.tasks[0].title).toBe('Seed task');
    expect(db.tasks[0].version).toBe(7);
  });

  it('потолок 50 элементов: 51 правка отклоняется до домена', async () => {
    useDb();
    const updates = Array.from({ length: 51 }, (_, i) => ({
      task_id: `t-${i}`,
      version: 1,
      title: 'X',
    }));
    await expect(updateTasks({ ...ctx, updates })).rejects.toMatchObject({
      code: 400,
      type: 'invalid_params',
    });
    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });
});

describe('get_subtasks: пакетный режим', () => {
  it('task_ids возвращает results по каждому родителю с частичным успехом', async () => {
    useDb({
      tasks: [
        seededTask({ id: 'task-1', title: 'Parent 1', task_number: 1 }),
        seededTask({ id: 'task-2', title: 'Parent 2', task_number: 2 }),
        {
          ...seededTask({ id: 'sub-1', title: 'Sub 1', task_number: null }),
          parent_task_id: 'task-1',
          subtask_index: 0,
          version: 1,
        },
        {
          ...seededTask({ id: 'sub-2', title: 'Sub 2', task_number: null }),
          parent_task_id: 'task-1',
          subtask_index: 1,
          version: 1,
        },
      ],
    });

    const result = await getSubtasks({
      ...ctx,
      task_ids: ['task-1', 'missing', 'task-2'],
    } as never);

    if (!result.success) throw new Error('expected success');
    const batch = result as any;
    expect(batch.results).toHaveLength(3);
    expect(batch.results[0]).toMatchObject({
      task_id: 'task-1',
      success: true,
    });
    expect(batch.results[0].subtasks.map((s: any) => s.title)).toEqual(['Sub 1', 'Sub 2']);
    expect(batch.results[0].subtasks[0]).toMatchObject({
      parent_task_id: 'task-1',
      subtask_index: 0,
      full_id: 'ONIT-1-SUB-0',
    });
    expect(batch.results[1]).toMatchObject({
      task_id: 'missing',
      success: false,
      error: { code: 404, type: 'task_not_found' },
    });
    expect(batch.results[2]).toMatchObject({
      task_id: 'task-2',
      success: true,
      subtasks: [],
    });
  });

  it('одиночный task_id сохраняет прежний формат ответа', async () => {
    useDb({
      tasks: [
        seededTask({ id: 'task-1', title: 'Parent', task_number: 1 }),
        {
          ...seededTask({ id: 'sub-1', title: 'Sub', task_number: null }),
          parent_task_id: 'task-1',
          subtask_index: 0,
          version: 1,
        },
      ],
    });

    const result = await getSubtasks({ ...ctx, task_id: 'task-1' } as never);
    if (!result.success) throw new Error('expected success');
    expect((result as any).subtasks).toHaveLength(1);
    expect((result as any).subtasks[0].title).toBe('Sub');
  });

  it('51 task_id отклоняется с invalid_params', async () => {
    useDb();
    await expect(
      getSubtasks({ ...ctx, task_ids: Array.from({ length: 51 }, (_, i) => `t-${i}`) } as never),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });
});

describe('ONIT-93: экономия вызовов', () => {
  it('30 задач и 20 правок выполняются двумя пакетными вызовами', async () => {
    const db = useDb();
    const created = await createTasks({
      ...ctx,
      tasks: Array.from({ length: 30 }, (_, i) => ({
        title: `Batch task ${i}`,
        column: 'backlog',
      })),
    });
    if (!created.success) throw new Error('expected success');
    expect(created.created_count).toBe(30);
    expect(created.failed_count).toBe(0);

    const taskIds = created.results.map((r: any) => r.task.task_id);
    const started = Date.now();
    const updated = await updateTasks({
      ...ctx,
      updates: taskIds.slice(0, 20).map((taskId: string) => ({
        task_id: taskId,
        version: 1,
        title: 'Обновлено пакетом',
      })),
    });
    const elapsedMs = Date.now() - started;

    if (!updated.success) throw new Error('expected success');
    expect(updated.updated_count).toBe(20);
    expect(updated.failed_count).toBe(0);
    expect(db.tasks).toHaveLength(30);

    // Пятьдесят операций — два пакетных вызова: одна единица work + одна board.
    expect(checkAndDecrementQuota).toHaveBeenCalledTimes(2);
    expect(checkAndDecrementQuota).toHaveBeenNthCalledWith(1, WS, 'agent-1', 'work');
    expect(checkAndDecrementQuota).toHaveBeenNthCalledWith(2, WS, 'agent-1', 'board');
    expect(checkTaskCreationRateLimit).toHaveBeenCalledTimes(1);
    expect(logAgentEvent).toHaveBeenCalledTimes(2);
    expect(vi.mocked(logAgentEvent).mock.calls.map((c) => c[2])).toEqual([
      'create_tasks',
      'update_tasks',
    ]);
    // Замер времени на фейковой БД (реальный серверный вызов — один HTTP).
    expect(elapsedMs).toBeLessThan(5000);
  });
});
