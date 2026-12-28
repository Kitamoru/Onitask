/**
 * dry_run для мутирующих MCP-инструментов (ONIT-56).
 *
 * Мокаются только БД, квота/аудит/rate-limit: валидация, права, гарды и
 * построение предпросмотра выполняются реально. Фейковый клиент записывает
 * любые insert/update/delete/upsert и RPC — тесты требуют пустой список.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  checkAndDecrementQuota: vi.fn(async () => {}),
  checkTaskCreationRateLimit: vi.fn(async () => {}),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
  getTaskById: vi.fn(async () => null),
  readAgentQuota: vi.fn(async () => null),
}));

import { getSupabaseClient, checkAndDecrementQuota, checkTaskCreationRateLimit, logAgentEvent, getTaskById } from '@core/shared/mcpAuth';
import { createTask } from '@core/domain/agent/createTask';
import { updateTask } from '@core/domain/agent/updateTask';
import { moveTask } from '@core/domain/agent/moveTask';
import { deleteTask } from '@core/domain/agent/deleteTask';
import { escalateTask } from '@core/domain/agent/escalateTask';
import { handoffTask } from '@core/domain/agent/handoffTask';
import { addRelation } from '@core/domain/agent/addRelation';
import { removeRelation } from '@core/domain/agent/removeRelation';
import { addComment } from '@core/domain/agent/addComment';

type Row = Record<string, unknown>;
type Db = Record<string, Row[]>;

function buildClient(db: Db) {
  const writes: Array<{ op: string; table: string; payload?: unknown }> = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let mode: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    let selectOpts: { count?: string; head?: boolean } | undefined;
    const self: Record<string, any> = {};
    const rows = () => (db[table] ??= []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));
    const resolve = () => {
      if (mode !== 'select') return { data: null, error: null };
      if (selectOpts?.head) return { data: null, count: matches().length, error: null };
      return { data: matches(), error: null };
    };

    self.select = (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      selectOpts = opts;
      return self;
    };
    self.insert = (row: Row) => {
      mode = 'insert';
      writes.push({ op: 'insert', table, payload: row });
      return self;
    };
    self.update = (row: Row) => {
      mode = 'update';
      writes.push({ op: 'update', table, payload: row });
      return self;
    };
    self.delete = () => {
      mode = 'delete';
      writes.push({ op: 'delete', table });
      return self;
    };
    self.upsert = (row: Row) => {
      mode = 'upsert';
      writes.push({ op: 'upsert', table, payload: row });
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
    self.order = () => self;
    self.limit = () => self;
    self.not = () => self;
    self.maybeSingle = async () => ({ data: matches()[0] ?? null, error: null });
    self.single = async () => ({ data: matches()[0] ?? null, error: null });
    self.then = (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onF, onR);
    return self;
  };

  const client = {
    from: (table: string) => chain(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: null, error: null };
    },
    __writes: writes,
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

const taskRow = (over: Row = {}): Row => ({
  id: 'task-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: AGENT_WORKER_ID,
  assigned_to: null,
  column: 'in_progress',
  version: 7,
  needs_human: false,
  escalation_reason: null,
  reviewer_id: null,
  metadata: {},
  title: 'Agent task',
  description: 'Old description',
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: 2,
  is_blocked: false,
  is_inbox: false,
  handoff_to: null,
  handoff_notes: null,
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
  return client;
}

function expectNoSideEffects() {
  expect(client.__writes).toEqual([]);
  expect(client.__rpcCalls).toEqual([]);
  expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  expect(logAgentEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('dry_run: create_task', () => {
  it('валидирует аргументы и показывает будущую задачу без записи и квоты', async () => {
    useDb({ tasks: [taskRow({ id: 'task-2', column: 'backlog' })] });

    const result = await createTask({
      ...ctx,
      title: 'Новая задача',
      description: 'Описание',
      priority: 'high',
      tags: ['mcp'],
      deadline: '2026-12-31T12:00:00.000Z',
      complexity: 2,
      blocked_by: 'task-2',
      dry_run: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'create_task',
      blocked_by: 'task-2',
      task: {
        title: 'Новая задача',
        column: 'backlog',
        priority: 'high',
        tags: ['mcp'],
        is_blocked: true,
        version: 1,
      },
    });
    expect(checkTaskCreationRateLimit).toHaveBeenCalledTimes(1);
    expectNoSideEffects();
  });

  it('ошибка валидации та же: несуществующий блокер', async () => {
    useDb({ tasks: [] });
    await expect(
      createTask({ ...ctx, title: 'X', blocked_by: 'missing', dry_run: true }),
    ).rejects.toMatchObject({ code: 404, type: 'blocker_not_found' });
    expectNoSideEffects();
  });
});

describe('dry_run: update_task', () => {
  it('показывает changes/before и не пишет UPDATE', async () => {
    useDb({ tasks: [taskRow()] });

    const result = await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      title: '  Новое название  ',
      priority: 'high',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'update_task',
      task_id: 'task-1',
      updated_fields: ['title', 'priority'],
      changes: { title: 'Новое название', priority: 'high' },
      before: { version: 7, title: 'Agent task', priority: 'medium' },
    });
    expectNoSideEffects();
  });

  it('dry_run ловит version_conflict до записи', async () => {
    useDb({ tasks: [taskRow()] });
    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 6, title: 'X', dry_run: true }),
    ).rejects.toMatchObject({ code: 409, type: 'version_conflict' });
    expectNoSideEffects();
  });
});

describe('dry_run: move_task', () => {
  it('показывает переход колонки и не пишет UPDATE/историю/аудит', async () => {
    useDb({ tasks: [taskRow()] });

    const result = await moveTask({
      ...ctx,
      task_id: 'task-1',
      target_column: 'review',
      version: 7,
      reason: 'готово к ревью',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'move_task',
      task_id: 'task-1',
      from_column: 'in_progress',
      to_column: 'review',
      version: 7,
      changes: { column: 'review', is_inbox: false },
    });
    expectNoSideEffects();
  });

  it('dry_run ловит version_conflict', async () => {
    useDb({ tasks: [taskRow()] });
    await expect(
      moveTask({ ...ctx, task_id: 'task-1', target_column: 'done', version: 6, dry_run: true }),
    ).rejects.toMatchObject({ code: 409, type: 'version_conflict' });
    expectNoSideEffects();
  });
});

describe('dry_run: delete_task', () => {
  it('показывает удаляемую задачу без каскада, квоты и аудита', async () => {
    useDb({ tasks: [taskRow()] });

    const result = await deleteTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'delete_task',
      task_id: 'task-1',
      version: 7,
      task: { id: 'task-1', title: 'Agent task', column: 'in_progress', version: 7 },
    });
    expect(getTaskById).not.toHaveBeenCalled();
    expectNoSideEffects();
  });
});

describe('dry_run: escalate_task', () => {
  it('показывает before/changes без UPDATE, квоты и аудита', async () => {
    useDb({ tasks: [taskRow()] });

    const result = await escalateTask({
      ...ctx,
      task_id: 'task-1',
      reason: 'out_of_scope',
      suggested_action: 'Обсудить с человеком',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'escalate_task',
      task_id: 'task-1',
      before: { needs_human: false, version: 7 },
      changes: {
        needs_human: true,
        escalation_reason: 'out_of_scope',
        suggested_action: 'Обсудить с человеком',
      },
    });
    expectNoSideEffects();
  });
});

describe('dry_run: handoff_task', () => {
  it('показывает получателя и изменения без UPDATE, квоты и аудита', async () => {
    useDb({
      tasks: [taskRow()],
      workers: [{ id: 'worker-target', workspace_id: WS, source_id: 'AgentB', is_active: true }],
    });

    const result = await handoffTask({
      ...ctx,
      task_id: 'task-1',
      target_agent: 'AgentB',
      handoff_notes: 'Передаю контекст',
      move_to_column: 'review',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'handoff_task',
      task_id: 'task-1',
      target_agent: 'AgentB',
      target_worker_id: 'worker-target',
      move_to_column: 'review',
      before: { handoff_to: null, column: 'in_progress', version: 7 },
      changes: {
        handoff_to: 'worker-target',
        handoff_notes: 'Передаю контекст',
        column: 'review',
        is_inbox: false,
      },
    });
    expectNoSideEffects();
  });
});

describe('dry_run: add_relation / remove_relation', () => {
  it('add_relation показывает создаваемую связь без RPC, квоты и аудита', async () => {
    useDb({ tasks: [taskRow(), taskRow({ id: 'task-2', title: 'Other task', column: 'backlog' })] });

    const result = await addRelation({
      ...ctx,
      task_id: 'task-1',
      related_task_id: 'task-2',
      direction: 'blocked_by',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'add_relation',
      from_task_id: 'task-2',
      to_task_id: 'task-1',
      already_exists: false,
      relation_id: null,
      changes: {
        relation_type: 'blocks',
        from_task_id: 'task-2',
        to_task_id: 'task-1',
        created_by: AGENT_WORKER_ID,
      },
    });
    expectNoSideEffects();
  });

  it('remove_relation показывает снятие своей связи без RPC, квоты и аудита', async () => {
    useDb({
      tasks: [taskRow(), taskRow({ id: 'task-2', title: 'Other task', column: 'backlog' })],
      task_relations: [
        {
          id: 'rel-1',
          workspace_id: WS,
          from_task_id: 'task-2',
          to_task_id: 'task-1',
          relation_type: 'blocks',
          created_by: AGENT_WORKER_ID,
        },
      ],
    });

    const result = await removeRelation({
      ...ctx,
      task_id: 'task-1',
      related_task_id: 'task-2',
      direction: 'blocked_by',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'remove_relation',
      from_task_id: 'task-2',
      to_task_id: 'task-1',
      relation_id: 'rel-1',
      already_removed: false,
      changes: { remove_relation_id: 'rel-1' },
    });
    expectNoSideEffects();
  });
});

describe('dry_run: add_comment', () => {
  it('показывает комментарий без INSERT и аудита', async () => {
    useDb({ tasks: [taskRow()] });

    const result = await addComment({
      ...ctx,
      task_id: 'task-1',
      body: '  Готово  ',
      dry_run: true,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.preview).toMatchObject({
      action: 'add_comment',
      task_id: 'task-1',
      task_title: 'Agent task',
      comment: {
        author_name: 'agent-1',
        author_type: 'agent',
        body: 'Готово',
        source: 'mcp',
      },
    });
    expectNoSideEffects();
  });

  it('валидация та же: пустой комментарий отклоняется', async () => {
    useDb({ tasks: [taskRow()] });
    await expect(
      addComment({ ...ctx, task_id: 'task-1', body: '   ', dry_run: true }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
    expectNoSideEffects();
  });
});
