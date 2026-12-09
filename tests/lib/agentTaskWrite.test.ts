/**
 * update_task / create_subtask на агентской поверхности.
 *
 * Мокается ТОЛЬКО БД (getSupabaseClient) и квота/аудит. Права считает РЕАЛЬНОЕ
 * чистое правило `getSubtaskPermission` через `assertAgentCanEdit` — если
 * проверку прав выключить, тесты «посторонний агент получает 403» упадут.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HUMAN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_AGENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
/** Человек, выпустивший MCP-ключ (mcp_agent_keys.created_by). */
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
import { createSubtask } from '@core/domain/agent/createSubtask';
import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

interface ClientOptions {
  tasks?: Row[];
  workers?: Row[];
  /** Сколько строк отдаёт оптимистичный UPDATE (0 = version не совпал). */
  updateMatches?: (filters: Record<string, unknown>) => boolean;
}

function buildClient(options: ClientOptions = {}) {
  const tasks = options.tasks ?? [];
  const workers = options.workers ?? [];
  const state = {
    updates: [] as Array<{ filters: Record<string, unknown>; payload: Row }>,
    inserts: [] as Row[],
  };

  const matches = (row: Row, filters: Record<string, unknown>) =>
    Object.entries(filters).every(([col, value]) => row[col] === value);

  const resolveMany = (table: string, filters: Record<string, unknown>) => {
    if (table === 'tasks') {
      return tasks.filter((row) => matches(row, filters));
    }
    if (table === 'workers') {
      return workers.filter((row) => matches(row, filters));
    }
    return [];
  };

  const chain = (table: string) => {
    const filters: Record<string, unknown> = {};
    let mode: 'select' | 'update' | 'insert' = 'select';
    let payload: Row = {};

    const self: Record<string, unknown> = {};
    const resolve = () => {
      if (mode === 'update') {
        const ok = options.updateMatches
          ? options.updateMatches(filters)
          : true;
        return { data: ok ? [{ id: filters.id }] : [], error: null };
      }
      if (mode === 'insert') {
        return { data: { ...payload, id: 'new-sub', version: 1 }, error: null };
      }
      return { data: resolveMany(table, filters), error: null };
    };

    self.select = () => self;
    self.update = (values: Row) => {
      mode = 'update';
      payload = values;
      state.updates.push({ filters, payload: values });
      return self;
    };
    self.insert = (values: Row) => {
      mode = 'insert';
      payload = values;
      state.inserts.push(values);
      return self;
    };
    self.eq = (column: string, value: unknown) => {
      filters[column] = value;
      return self;
    };
    self.is = () => self;
    self.order = () => self;
    self.limit = () => self;
    self.maybeSingle = async () => {
      const rows = resolveMany(table, filters);
      return { data: rows[0] ?? null, error: null };
    };
    self.single = async () => resolve();
    self.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(resolve()).then(onFulfilled, onRejected);

    return self;
  };

  const client = {
    from: (table: string) => chain(table),
    rpc: async () => ({ data: 'ONIT-1-SUB-1', error: null }),
    __state: state,
  };

  return client as unknown as ReturnType<typeof getSupabaseClient> & {
    __state: typeof state;
  };
}

const baseTask = (over: Row = {}): Row => ({
  id: 'task-1',
  workspace_id: WS,
  parent_task_id: null,
  created_by: OTHER_AGENT_ID,
  assigned_to: AGENT_WORKER_ID, // агент — исполнитель
  column: 'in_progress',
  version: 7,
  needs_human: false,
  title: 'Старое название',
  description: 'Старое описание',
  priority: 'medium',
  deadline: null,
  tags: [],
  complexity: 2,
  ...over,
});

const key = {
  workspaceId: WS,
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyAgentName: 'agent-1',
  // По умолчанию владелец ключа — owner доски (реальная прод-конфигурация):
  // форс-мейдж делает потолок no-op. Тесты на потолок меняют это поле.
  keyOwnerWorkerId: OWNER_ID as string | null,
  keyOwnerRole: 'owner' as string | null,
};

const ctx = { key, agentName: 'agent-1' };

function useClient(options: ClientOptions = {}) {
  const client = buildClient(options);
  vi.mocked(getSupabaseClient).mockReturnValue(client);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  key.keyOwnerWorkerId = OWNER_ID;
  key.keyOwnerRole = 'owner';
});

describe('update_task — права', () => {
  it('исполнитель может править задачу: патч уходит, событие пишется', async () => {
    const client = useClient({ tasks: [baseTask()] });

    const result = await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      title: 'Новое название',
      priority: 'high',
    });

    expect(result.success).toBe(true);
    const payload = client.__state.updates[0].payload;
    expect(payload.title).toBe('Новое название');
    expect(payload.priority).toBe('high');
    // Memento: состояние ДО по изменённым полям.
    expect(vi.mocked(logAgentEvent).mock.calls[0][6]).toMatchObject({
      title: 'Старое название',
      priority: 'medium',
    });
  });

  it('автор задачи может править', async () => {
    useClient({ tasks: [baseTask({ created_by: AGENT_WORKER_ID, assigned_to: null })] });

    const result = await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      description: 'Описание',
    });

    expect(result.success).toBe(true);
  });

  it('посторонний агент получает 403 и квота НЕ списывается', async () => {
    useClient({
      tasks: [baseTask({ created_by: OTHER_AGENT_ID, assigned_to: HUMAN_ID })],
    });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'Взлом' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('права на ПОДЗАДАЧУ наследуются от родителя', async () => {
    useClient({
      tasks: [
        baseTask({
          id: 'sub-1',
          parent_task_id: 'task-1',
          assigned_to: HUMAN_ID,
          created_by: HUMAN_ID,
        }),
        // Родитель назначен агенту → агент вправе править подзадачу.
        baseTask({ id: 'task-1', assigned_to: AGENT_WORKER_ID }),
      ],
    });

    const result = await updateTask({
      ...ctx,
      task_id: 'sub-1',
      version: 7,
      title: 'Подзадача обновлена',
    });

    expect(result.success).toBe(true);
  });
});

describe('update_task — инварианты и валидация', () => {
  it('version обязателен', async () => {
    useClient({ tasks: [baseTask()] });

    await expect(
      updateTask({
        ...ctx,
        task_id: 'task-1',
        version: undefined as unknown as number,
        title: 'X',
      }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });

  it('несовпадение version → 409 version_conflict', async () => {
    useClient({
      tasks: [baseTask()],
      updateMatches: () => false,
    });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'X' }),
    ).rejects.toMatchObject({ code: 409, type: 'version_conflict' });
  });

  it('эскалированная задача заморожена (needs_human)', async () => {
    useClient({ tasks: [baseTask({ needs_human: true })] });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'X' }),
    ).rejects.toMatchObject({ code: 409, type: 'task_escalated' });
  });

  it('без полей — 400, в БД ничего не уходит', async () => {
    const client = useClient({ tasks: [baseTask()] });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7 }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });

    expect(client.__state.updates).toHaveLength(0);
  });

  it('колонка не меняется: патч никогда не содержит column', async () => {
    const client = useClient({ tasks: [baseTask()] });

    await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      title: 'X',
      // @ts-expect-error — column не входит в контракт update_task
      column: 'done',
    });

    expect(client.__state.updates[0].payload).not.toHaveProperty('column');
  });

  it('пустой title и битый deadline отклоняются', async () => {
    useClient({ tasks: [baseTask()] });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: '   ' }),
    ).rejects.toMatchObject({ code: 400 });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, deadline: 'не дата' }),
    ).rejects.toMatchObject({ code: 400 });
  });

  it('assignee = null снимает исполнителя', async () => {
    const client = useClient({ tasks: [baseTask()] });

    await updateTask({ ...ctx, task_id: 'task-1', version: 7, assignee: null });

    expect(client.__state.updates[0].payload.assigned_to).toBeNull();
  });

  it('подзадачу нельзя назначить AI-агенту (ADR SUB-01)', async () => {
    useClient({
      tasks: [baseTask({ id: 'sub-1', parent_task_id: 'task-1' })],
      workers: [
        {
          id: OTHER_AGENT_ID,
          source_id: 'agent::other',
          workspace_id: WS,
          is_active: true,
          type: 'agent',
        },
      ],
    });

    await expect(
      updateTask({
        ...ctx,
        task_id: 'sub-1',
        version: 7,
        assignee: 'agent::other',
      }),
    ).rejects.toMatchObject({ code: 400, type: 'subtask_assignee_forbidden' });
  });

  it('задача чужой доски не раскрывается (404)', async () => {
    useClient({ tasks: [] });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'X' }),
    ).rejects.toMatchObject({ code: 404, type: 'task_not_found' });
  });
});

describe('update_task — потолок по владельцу ключа', () => {
  it('member-владелец без прав на задачу → 403, даже если агент её исполнитель', async () => {
    key.keyOwnerRole = 'member';
    useClient({
      tasks: [baseTask({ created_by: HUMAN_ID, assigned_to: AGENT_WORKER_ID })],
    });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'X' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(checkAndDecrementQuota).not.toHaveBeenCalled();
  });

  it('member-владелец — автор задачи → разрешено', async () => {
    key.keyOwnerRole = 'member';
    useClient({
      tasks: [baseTask({ created_by: OWNER_ID, assigned_to: AGENT_WORKER_ID })],
    });

    const result = await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      title: 'X',
    });

    expect(result.success).toBe(true);
  });

  it('со-авторство: задачу создал агент этого ключа → member-владелец считается автором', async () => {
    key.keyOwnerRole = 'member';
    useClient({
      tasks: [baseTask({ created_by: AGENT_WORKER_ID, assigned_to: null })],
    });

    const result = await updateTask({
      ...ctx,
      task_id: 'task-1',
      version: 7,
      title: 'Своя задача агента',
    });

    expect(result.success).toBe(true);
  });

  it('задача ЧУЖОГО агента со-авторства не даёт', async () => {
    key.keyOwnerRole = 'member';
    useClient({
      tasks: [
        baseTask({ created_by: OTHER_AGENT_ID, assigned_to: AGENT_WORKER_ID }),
      ],
    });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'X' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
  });

  it('ключ без владельца-человека — fail-closed 403', async () => {
    key.keyOwnerWorkerId = null;
    key.keyOwnerRole = null;
    useClient({ tasks: [baseTask()] });

    await expect(
      updateTask({ ...ctx, task_id: 'task-1', version: 7, title: 'X' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });
  });
});

describe('create_subtask', () => {
  const parent = baseTask({
    id: 'task-1',
    assigned_to: AGENT_WORKER_ID,
    created_by: HUMAN_ID,
    parent_task_id: null,
    column: 'in_progress',
  });

  it('создаёт подзадачу: автор — агент, source=mcp, позиция = max+1', async () => {
    const client = useClient({
      tasks: [parent, { id: 'sub-9', parent_task_id: 'task-1', subtask_index: 4 }],
      workers: [
        { id: HUMAN_ID, type: 'human', workspace_id: WS, is_active: true },
      ],
    });

    const result = await createSubtask({
      ...ctx,
      parent_task_id: 'task-1',
      title: 'Написать текст',
    });

    expect(result.success).toBe(true);
    const inserted = client.__state.inserts[0];
    expect(inserted).toMatchObject({
      parent_task_id: 'task-1',
      // max+1, а не count+1: удаление подзадачи не сдвигает позиции.
      subtask_index: 5,
      created_by: AGENT_WORKER_ID,
      source: 'mcp',
      column: 'backlog',
      is_inbox: false,
      // Ревьюер — автор родителя, он человек.
      reviewer_id: HUMAN_ID,
    });
  });

  it('подзадача для подзадачи запрещена', async () => {
    useClient({
      tasks: [baseTask({ id: 'sub-1', parent_task_id: 'task-1', assigned_to: AGENT_WORKER_ID })],
    });

    await expect(
      createSubtask({ ...ctx, parent_task_id: 'sub-1', title: 'Ещё глубже' }),
    ).rejects.toMatchObject({ code: 400 });
  });

  it('без прав на родителя — 403 и вставки не было', async () => {
    const client = useClient({
      tasks: [baseTask({ id: 'task-1', assigned_to: HUMAN_ID, created_by: HUMAN_ID })],
    });

    await expect(
      createSubtask({ ...ctx, parent_task_id: 'task-1', title: 'Чужая' }),
    ).rejects.toMatchObject({ code: 403, type: 'task_forbidden' });

    expect(client.__state.inserts).toHaveLength(0);
  });

  it('лимит 10 подзадач — 409 ДО вставки', async () => {
    const client = useClient({
      tasks: [
        parent,
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `sub-${i}`,
          parent_task_id: 'task-1',
          subtask_index: i + 1,
        })),
      ],
    });

    await expect(
      createSubtask({ ...ctx, parent_task_id: 'task-1', title: 'Одиннадцатая' }),
    ).rejects.toMatchObject({ code: 409, type: 'subtask_limit_reached' });

    expect(client.__state.inserts).toHaveLength(0);
  });

  it('исполнителем подзадачи не может быть агент', async () => {
    useClient({
      tasks: [parent],
      workers: [
        {
          id: OTHER_AGENT_ID,
          source_id: 'agent::other',
          workspace_id: WS,
          is_active: true,
          type: 'agent',
        },
      ],
    });

    await expect(
      createSubtask({
        ...ctx,
        parent_task_id: 'task-1',
        title: 'Подзадача',
        assignee: 'agent::other',
      }),
    ).rejects.toMatchObject({ code: 400, type: 'subtask_assignee_forbidden' });
  });

  it('пустое содержание отклоняется', async () => {
    useClient({ tasks: [parent] });

    await expect(
      createSubtask({ ...ctx, parent_task_id: 'task-1', title: '   ' }),
    ).rejects.toMatchObject({ code: 400 });
  });
});
