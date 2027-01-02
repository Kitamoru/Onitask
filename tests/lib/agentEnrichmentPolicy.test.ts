/**
 * Политика обогащения agent-created задач (ТР 2027-01-02, решения 1А/2А/3Б/4А).
 * Мокаются только БД, квота/аудит/rate-limit: резолвер стратегии, валидация,
 * INSERT задачи и deterministic-строка task_enrichments выполняются реально.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HUMAN_WORKER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_AGENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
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
  };
});

import { getSupabaseClient, logAgentEvent } from '@core/shared/mcpAuth';
import { createTask } from '@core/domain/agent/createTask';
import { createTasks } from '@core/domain/agent/createTasks';
import { resolveAgentTaskEnrichment } from '@core/domain/agent/enrichmentPolicy';

type Row = Record<string, any>;
type Db = Record<string, Row[]>;

function buildClient(db: Db, opts: { failDeterministicInsert?: boolean } = {}) {
  let idCounter = 0;
  let taskNumberCounter = 100;
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let failedDeterministic = 0;

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Row = {};
    let selectOpts: { count?: string; head?: boolean } | undefined;

    const self: Record<string, any> = {};
    const rows = () => (db[table] ??= []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    const resolve = () => {
      if (mode === 'delete') {
        const matched = matches();
        db[table] = rows().filter((row) => !filters.every((f) => f(row)));
        return { data: matched, error: null };
      }
      if (mode === 'insert') {
        if (
          opts.failDeterministicInsert &&
          table === 'task_enrichments' &&
          payload.model_used === 'deterministic'
        ) {
          failedDeterministic++;
          return { data: null, error: { code: '23514', message: 'deterministic insert failed' } };
        }
        const row: Row = {
          id: `${table}-new-${++idCounter}`,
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
      return { data: matches(), error: null };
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
      return { data: null, error: null };
    },
    __rpcCalls: rpcCalls,
    __failedDeterministic: () => failedDeterministic,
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

const workersSeed = (): Row[] => [
  {
    id: AGENT_WORKER_ID,
    workspace_id: WS,
    source_id: 'agent-1',
    type: 'agent',
    is_active: true,
  },
  {
    id: HUMAN_WORKER_ID,
    workspace_id: WS,
    source_id: 'human-1',
    type: 'human',
    is_active: true,
  },
  {
    id: OTHER_AGENT_ID,
    workspace_id: WS,
    source_id: 'other-agent',
    type: 'agent',
    is_active: true,
  },
];

type Client = ReturnType<typeof buildClient>;
let client: Client;

function useDb(seed: Partial<Db> = {}, opts?: { failDeterministicInsert?: boolean }) {
  const db: Db = {
    tasks: [],
    workers: workersSeed(),
    workspaces: [{ id: WS, task_prefix: 'ONIT' }],
    task_enrichments: [],
    task_relations: [],
    ...seed,
  };
  client = buildClient(db, opts);
  vi.mocked(getSupabaseClient).mockReturnValue(client as never);
  return db;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveAgentTaskEnrichment (чистый резолвер)', () => {
  it.each([
    ['одиночная вне inbox без исполнителя → light', { isInbox: false, batchSize: 1 }, 'light'],
    ['batchSize по умолчанию = 1 → light', { isInbox: false }, 'light'],
    ['батч N>1 вне inbox → skip', { isInbox: false, batchSize: 2 }, 'skip'],
    ['inbox → skip', { isInbox: true, batchSize: 1 }, 'skip'],
    ['человек-исполнитель → standard', { isInbox: false, assignedWorkerType: 'human' }, 'standard'],
    ['человек-исполнитель в inbox → standard', { isInbox: true, assignedWorkerType: 'human' }, 'standard'],
    ['агент-исполнитель → skip', { isInbox: false, assignedWorkerType: 'agent' }, 'skip'],
    [
      'агент-исполнитель важнее explicit override',
      { isInbox: false, assignedWorkerType: 'agent', explicit: 'standard' as const },
      'skip',
    ],
    ['explicit skip на одиночной → skip', { isInbox: false, explicit: 'skip' as const }, 'skip'],
    ['explicit standard на одиночной → standard', { isInbox: false, explicit: 'standard' as const }, 'standard'],
    ['explicit light на батче → light', { isInbox: false, batchSize: 2, explicit: 'light' as const }, 'light'],
    ['explicit light в inbox → light', { isInbox: true, explicit: 'light' as const }, 'light'],
  ] as const)('%s', (_name, input, expected) => {
    expect(resolveAgentTaskEnrichment(input as never)).toBe(expected);
  });
});

describe('createTask: стратегия и deterministic-строка', () => {
  it('одиночная вне inbox без исполнителя → light, без строки task_enrichments', async () => {
    const db = useDb();

    const result = await createTask({ ...ctx, title: 'Одиночная', column: 'backlog' });

    expect(result.success).toBe(true);
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0]).toMatchObject({ enrichment_strategy: 'light', is_inbox: false });
    expect(db.task_enrichments).toEqual([]);
    expect(logAgentEvent).toHaveBeenCalledWith(
      WS,
      'agent-1',
      'create_task',
      db.tasks[0].id,
      expect.any(String),
      expect.objectContaining({ enrichment_strategy: 'light' }),
      null,
    );
  });

  it('inbox (без колонки) → skip и deterministic-строка', async () => {
    const db = useDb();

    const result = await createTask({ ...ctx, title: 'Inbox' });

    expect(result.success).toBe(true);
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0]).toMatchObject({ enrichment_strategy: 'skip', is_inbox: true });
    expect(db.task_enrichments).toHaveLength(1);
    expect(db.task_enrichments[0]).toMatchObject({
      task_id: db.tasks[0].id,
      workspace_id: WS,
      cognitive_weight: null,
      story_points: null,
      enrichment_status: 'done',
      model_used: 'deterministic',
      hint_null_reason: 'skip',
    });
  });

  it('человек-исполнитель → standard, без deterministic-строки', async () => {
    const db = useDb();

    const result = await createTask({
      ...ctx,
      title: 'Человеку',
      column: 'backlog',
      assignee: 'human-1',
    });

    expect(result.success).toBe(true);
    expect(db.tasks[0]).toMatchObject({
      enrichment_strategy: 'standard',
      assigned_to: HUMAN_WORKER_ID,
    });
    expect(db.task_enrichments).toEqual([]);
  });

  it('агент-исполнитель → skip даже при explicit standard; строка deterministic', async () => {
    const db = useDb();

    await createTask({
      ...ctx,
      title: 'Агенту',
      column: 'backlog',
      assignee: 'other-agent',
      enrichment: 'standard',
    });

    expect(db.tasks[0]).toMatchObject({
      enrichment_strategy: 'skip',
      assigned_to: OTHER_AGENT_ID,
    });
    expect(db.task_enrichments).toHaveLength(1);
    expect(db.task_enrichments[0]).toMatchObject({
      task_id: db.tasks[0].id,
      model_used: 'deterministic',
      hint_null_reason: 'skip',
    });
  });

  it('явный enrichment=standard на одиночной unassigned → standard', async () => {
    const db = useDb();

    await createTask({ ...ctx, title: 'Явный standard', column: 'backlog', enrichment: 'standard' });

    expect(db.tasks[0].enrichment_strategy).toBe('standard');
    expect(db.task_enrichments).toEqual([]);
  });

  it('невалидный enrichment → invalid_params до любых записей', async () => {
    const db = useDb();

    await expect(
      createTask({ ...ctx, title: 'X', column: 'backlog', enrichment: 'turbo' as never }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expect(db.tasks).toEqual([]);
    expect(db.task_enrichments).toEqual([]);
  });

  it('ошибка записи deterministic-строки → задача откатывается, ошибка наружу', async () => {
    const db = useDb({}, { failDeterministicInsert: true });

    await expect(createTask({ ...ctx, title: 'Inbox fail' })).rejects.toMatchObject({
      code: 500,
      type: 'internal_error',
    });
    expect(client.__failedDeterministic()).toBe(1);
    expect(db.tasks).toEqual([]);
    expect(db.task_enrichments).toEqual([]);
    expect(logAgentEvent).not.toHaveBeenCalled();
  });

  it('dry_run показывает enrichment_strategy и ничего не пишет', async () => {
    const db = useDb();

    const light = await createTask({ ...ctx, title: 'Preview', column: 'backlog', dry_run: true });
    const inbox = await createTask({ ...ctx, title: 'Preview inbox', dry_run: true });

    expect(light.success).toBe(true);
    if (!light.success) throw new Error('expected success');
    expect(light.preview).toMatchObject({
      action: 'create_task',
      task: { enrichment_strategy: 'light', is_inbox: false },
    });
    expect(inbox.success).toBe(true);
    if (!inbox.success) throw new Error('expected success');
    expect(inbox.preview).toMatchObject({
      action: 'create_task',
      task: { enrichment_strategy: 'skip', is_inbox: true },
    });
    expect(db.tasks).toEqual([]);
    expect(db.task_enrichments).toEqual([]);
  });
});

describe('createTasks: batchSize и частичные ошибки', () => {
  it('батч N>1 вне inbox → skip у каждого + deterministic-строки', async () => {
    const db = useDb();

    const result = await createTasks({
      ...ctx,
      tasks: [
        { title: 'Пакет 1', column: 'backlog' },
        { title: 'Пакет 2', column: 'in_progress' },
      ],
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    expect(result.created_count).toBe(2);
    expect(result.failed_count).toBe(0);
    expect(db.tasks.map((t) => t.enrichment_strategy)).toEqual(['skip', 'skip']);
    expect(db.task_enrichments).toHaveLength(2);
    expect(db.task_enrichments.every((e) => e.model_used === 'deterministic')).toBe(true);
    expect(db.task_enrichments.every((e) => e.hint_null_reason === 'skip')).toBe(true);
    expect(logAgentEvent).toHaveBeenCalledTimes(1);
  });

  it('батч из 1 элемента считается одиночным → light без deterministic-строки', async () => {
    const db = useDb();

    const result = await createTasks({
      ...ctx,
      tasks: [{ title: 'Один', column: 'backlog' }],
    });

    expect(result.success).toBe(true);
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0].enrichment_strategy).toBe('light');
    expect(db.task_enrichments).toEqual([]);
  });

  it('explicit enrichment в элементе батча переопределяет дефолт', async () => {
    const db = useDb();

    await createTasks({
      ...ctx,
      tasks: [
        { title: 'Light в батче', column: 'backlog', enrichment: 'light' },
        { title: 'Default в батче', column: 'backlog' },
      ],
    });

    expect(db.tasks.find((t) => t.title === 'Light в батче')?.enrichment_strategy).toBe('light');
    expect(db.tasks.find((t) => t.title === 'Default в батче')?.enrichment_strategy).toBe('skip');
    expect(db.task_enrichments).toHaveLength(1);
    expect(db.task_enrichments[0].task_id).toBe(
      db.tasks.find((t) => t.title === 'Default в батче')?.id,
    );
  });

  it('невалидный enrichment валит только свой элемент пакета', async () => {
    const db = useDb();

    const result = await createTasks({
      ...ctx,
      tasks: [
        { title: 'Валидный 1', column: 'backlog' },
        { title: 'Битый', column: 'backlog', enrichment: 'turbo' },
        { title: 'Валидный 2', column: 'backlog' },
      ] as never,
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    expect(result.created_count).toBe(2);
    expect(result.failed_count).toBe(1);
    expect(result.results[1]).toMatchObject({
      success: false,
      error: { code: 400, type: 'invalid_params' },
    });
    expect(db.tasks.map((t) => t.title)).toEqual(['Валидный 1', 'Валидный 2']);
    expect(db.tasks.every((t) => t.enrichment_strategy === 'skip')).toBe(true);
    expect(db.task_enrichments).toHaveLength(2);
  });

  it('batch dry_run: preview содержит enrichment_strategy=skip и ничего не пишет', async () => {
    const db = useDb();

    const result = await createTasks({
      ...ctx,
      tasks: [
        { title: 'A', column: 'backlog' },
        { title: 'B', column: 'backlog' },
      ],
      dry_run: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    const preview = result.preview as any;
    expect(preview.action).toBe('create_tasks');
    expect(preview.results[0].preview.task.enrichment_strategy).toBe('skip');
    expect(preview.results[1].preview.task.enrichment_strategy).toBe('skip');
    expect(db.tasks).toEqual([]);
    expect(db.task_enrichments).toEqual([]);
  });
});
