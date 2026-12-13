/**
 * Мутации возвращают актуальную задачу (MCP §4.4/§4.10).
 *
 * Зачем: раньше update_task/move_task отдавали только task_id и version, и
 * агент обязан был звать get_task_context вторым запросом, чтобы увидеть
 * результат. Теперь мутация возвращает строку задачи.
 *
 * Мокается ТОЛЬКО клиент БД и квота/аудит: домен выполняется реально, поэтому
 * тест ломается, если ответ перестал содержать task.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  checkAndDecrementQuota: vi.fn(async () => {}),
  checkTaskCreationRateLimit: vi.fn(async () => {}),
  logAgentEvent: vi.fn(async () => {}),
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
}));

import { updateTask } from '@core/domain/agent/updateTask';
import { moveTask } from '@core/domain/agent/moveTask';
import { getSupabaseClient } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

const task = (over: Row = {}): Row => ({
  id: 'task-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: OWNER_ID,
  assigned_to: AGENT_WORKER_ID,
  column: 'in_progress',
  version: 7,
  needs_human: false,
  reviewer_id: null,
  title: 'Задача',
  description: 'Описание',
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: 2,
  is_inbox: false,
  is_blocked: false,
  updated_at: '2026-12-01T00:00:00Z',
  metadata: {},
  handoff_to: null,
  handoff_notes: null,
  ...over,
});

function buildClient(rows: Row[]) {
  const chain = (table: string) => {
    const filters: Record<string, unknown> = {};
    let mode: 'select' | 'update' = 'select';
    const self: Record<string, unknown> = {};

    const rowsFor = () =>
      table === 'tasks'
        ? rows.filter((row) =>
            Object.entries(filters).every(([col, value]) => row[col] === value),
          )
        : [];

    self.select = () => self;
    self.update = () => {
      mode = 'update';
      return self;
    };
    self.eq = (column: string, value: unknown) => {
      filters[column] = value;
      return self;
    };
    self.is = () => self;
    self.order = () => self;
    self.limit = () => self;
    self.maybeSingle = async () => ({
      data: rowsFor()[0] ?? null,
      error: null,
    });
    self.single = async () => ({
      data: mode === 'update' ? [{ id: filters.id }] : rowsFor(),
      error: null,
    });
    self.then = (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve({
        data: mode === 'update' ? [{ id: filters.id }] : rowsFor(),
        error: null,
      }).then(onFulfilled);

    return self;
  };

  const client = {
    from: (table: string) => chain(table),
    rpc: async () => ({ data: 'ONIT-39', error: null }),
  };

  return client as unknown as ReturnType<typeof getSupabaseClient>;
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSupabaseClient).mockReturnValue(
    buildClient([task()]),
  );
});

describe('update_task — возврат обновлённой задачи', () => {
  it('ответ содержит актуальную задачу', async () => {
    const result = await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      title: 'Новое название',
    });

    if (!result.success) throw new Error('expected success');
    expect(result.task.id).toBe('task-1');
    expect(result.task.title).toBe('Задача');
    expect(result.task.column).toBe('in_progress');
    expect(result.task.version).toBe(7);
    expect(result.task.priority).toBe('medium');
    expect(result.task.full_id).toBe('ONIT-39');
    expect(result.task.updated_at).toBe('2026-12-01T00:00:00Z');
  });
});

describe('move_task — возврат обновлённой задачи', () => {
  it('ответ содержит актуальную задачу', async () => {
    const result = await moveTask({
      ...ctx,
      task_id: 'task-1',
      target_column: 'review',
      version: 7,
    });

    if (!result.success) throw new Error('expected success');
    expect(result.task.id).toBe('task-1');
    expect(result.task.column).toBe('in_progress');
    expect(result.task.version).toBe(7);
    expect(result.task.full_id).toBe('ONIT-39');
  });
});
