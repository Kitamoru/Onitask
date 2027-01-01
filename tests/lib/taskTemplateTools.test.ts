import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  supabase: null as any,
  requireAgentWorker: vi.fn(async () => 'agent-w'),
  quota: vi.fn(async () => undefined),
  logEvent: vi.fn(async () => undefined),
}));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return {
    ...actual,
    getSupabaseClient: () => mocks.supabase,
    checkAndDecrementQuota: mocks.quota,
    logAgentEvent: mocks.logEvent,
  };
});
vi.mock('../../lib/shared/agentTaskAccess', () => ({
  requireAgentWorkerId: mocks.requireAgentWorker,
}));

import {
  applyTaskTemplate,
  createTaskTemplate,
  listTaskTemplates,
} from '../../lib/domain/agent/taskTemplateTools';
import { DomainError } from '../../lib/shared/errors';

const KEY_MEMBER = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 50,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: 'w3',
  keyOwnerRole: 'member',
};
const KEY_ADMIN = { ...KEY_MEMBER, keyOwnerWorkerId: 'w1', keyOwnerRole: 'admin' };
const KEY_ADMIN_NO_OWNER = { ...KEY_ADMIN, keyOwnerWorkerId: null };
const KEY_AGENT = { ...KEY_MEMBER, keyOwnerRole: 'member' };
const KEY_ASSISTANT_ADMIN = {
  ...KEY_ADMIN,
  keyOwnerWorkerId: null,
  role: 'admin',
};

const WORKERS = [
  { id: 'w1', workspace_id: 'ws-1', source_id: 'owner1', type: 'human', role: 'owner', is_active: true },
  { id: 'w2', workspace_id: 'ws-1', source_id: 'agent::Bot', type: 'agent', role: null, is_active: true },
  { id: 'w3', workspace_id: 'ws-1', source_id: 'member1', type: 'human', role: 'member', is_active: true },
  { id: 'w4', workspace_id: 'ws-1', source_id: 'inactive1', type: 'human', role: 'member', is_active: false },
  { id: 'w5', workspace_id: 'ws-2', source_id: 'other1', type: 'human', role: 'member', is_active: true },
];

const TEMPLATE = {
  id: 'tpl1',
  workspace_id: 'ws-1',
  name: 'Bug report',
  description: 'Шаблон бага',
  title: 'Баг: ',
  description_template: 'Описание бага',
  priority: 'high',
  tags: ['bug'],
  complexity: 2,
  cognitive_weight: 1,
  checklist: [{ title: 'Шаг 1', description: 'Сделать раз' }],
  is_archived: false,
  created_by: 'w1',
  updated_by: 'w1',
  created_at: '2027-01-01T00:00:00.000Z',
  updated_at: '2027-01-01T00:00:00.000Z',
};
const TEMPLATE_OTHER = { ...TEMPLATE, id: 'tpl2', name: 'Other template', is_archived: true };
const TEMPLATE_WS2 = { ...TEMPLATE, id: 'tpl3', workspace_id: 'ws-2', name: 'Foreign' };

function setupSupabase(options: {
  templates?: Array<Record<string, unknown>>;
  rpcResult?: unknown;
  rpcError?: unknown;
  errorTable?: string;
} = {}) {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    workers: WORKERS.map((row) => ({ ...row })),
    task_templates: (options.templates ?? [TEMPLATE, TEMPLATE_OTHER, TEMPLATE_WS2]).map((row) => ({
      ...row,
      checklist: Array.isArray(row.checklist) ? [...(row.checklist as unknown[])] : row.checklist,
    })),
  };
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  let seq = 100;
  const from = vi.fn((table: string) => {
    const state = {
      type: 'select' as 'select' | 'insert' | 'update',
      payload: null as Record<string, unknown> | null,
      filters: [] as Array<[string, unknown]>,
      order: null as { column: string; ascending: boolean } | null,
      limitN: null as number | null,
      single: null as 'maybe' | 'single' | null,
    };
    const matches = (row: Record<string, unknown>) =>
      state.filters.every(([column, value]) => row[column] === value);
    const execute = () => {
      if (options.errorTable === table) return { data: null, error: { message: 'boom' } };
      const rows = tables[table] ?? [];
      if (state.type === 'insert') {
        seq += 1;
        const created = {
          id: 'gen-' + seq,
          created_at: '2027-01-10T00:00:00.000Z',
          updated_at: '2027-01-10T00:00:00.000Z',
          is_archived: false,
          ...(state.payload ?? {}),
        };
        rows.push(created);
        return { data: state.single ? { ...created } : [{ ...created }], error: null };
      }
      if (state.type === 'update') {
        const targets = rows.filter(matches);
        for (const target of targets) Object.assign(target, state.payload ?? {}, { updated_at: '2027-01-11T00:00:00.000Z' });
        const data = targets.map((target) => ({ ...target }));
        return { data: state.single ? data[0] ?? null : data, error: null };
      }
      let out = rows.filter(matches).map((row) => ({ ...row }));
      if (state.order) {
        const { column, ascending } = state.order;
        out = out.sort((a, b) =>
          (String(a[column] ?? '') < String(b[column] ?? '') ? -1 : 1) * (ascending ? 1 : -1),
        );
      }
      if (state.limitN !== null) out = out.slice(0, state.limitN);
      if (state.single) return { data: out[0] ?? null, error: null };
      return { data: out, error: null };
    };
    const api: any = {
      select() {
        return api;
      },
      insert(payload: Record<string, unknown>) {
        state.type = 'insert';
        state.payload = payload;
        return api;
      },
      update(payload: Record<string, unknown>) {
        state.type = 'update';
        state.payload = payload;
        return api;
      },
      eq(column: string, value: unknown) {
        state.filters.push([column, value]);
        return api;
      },
      order(column: string, opts?: { ascending?: boolean }) {
        state.order = { column, ascending: opts?.ascending !== false };
        return api;
      },
      limit(n: number) {
        state.limitN = n;
        return api;
      },
      maybeSingle() {
        state.single = 'maybe';
        return api;
      },
      single() {
        state.single = 'single';
        return api;
      },
      then(resolve: any, reject: any) {
        try {
          return Promise.resolve(execute()).then(resolve, reject);
        } catch (error) {
          return Promise.reject(error).then(resolve, reject);
        }
      },
    };
    return api;
  });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    if (fn === 'create_task_from_template') {
      if (options.rpcError) return { data: null, error: options.rpcError };
      return {
        data: options.rpcResult ?? {
          task: { id: 'task-1', task_number: 42, full_id: 'ONIT-42', title: args.p_title, column: args.p_column, priority: args.p_priority, subtask_count: 1, created_at: '2027-01-10T00:00:00.000Z', version: 1 },
          subtasks: [{ id: 'sub-1', subtask_index: 1, title: 'Шаг 1', column: 'backlog' }],
        },
        error: null,
      };
    }
    return { data: null, error: null };
  });
  mocks.supabase = { from, rpc, tables };
  return { rpcCalls, tables };
}

beforeEach(() => {
  mocks.requireAgentWorker.mockClear();
  mocks.requireAgentWorker.mockResolvedValue('agent-w');
  mocks.quota.mockClear();
  mocks.logEvent.mockClear();
  setupSupabase();
});

describe('list_task_templates', () => {
  it('lists active workspace templates with checklist_count only', async () => {
    const res = await listTaskTemplates({ key: KEY_MEMBER });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.total).toBe(1);
    expect(res.templates).toHaveLength(1);
    expect(res.templates[0]).toMatchObject({
      id: 'tpl1',
      name: 'Bug report',
      title: 'Баг: ',
      priority: 'high',
      tags: ['bug'],
      complexity: 2,
      cognitive_weight: 1,
      checklist_count: 1,
    });
    expect(res.templates[0].checklist).toBeUndefined();
  });

  it('wraps database errors', async () => {
    setupSupabase({ errorTable: 'task_templates' });
    const error = await listTaskTemplates({ key: KEY_MEMBER }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });
  });
});

describe('create_task_template', () => {
  it('creates and updates templates for an active owner/admin', async () => {
    const created = await createTaskTemplate({
      key: KEY_ASSISTANT_ADMIN,
      actor_worker_id: 'w1',
      name: '  Release checklist  ',
      description: 'Релизный шаблон',
      title: 'Релиз',
      description_template: 'Подготовить релиз',
      priority: 'critical',
      tags: ['release', 'release', 'ops'],
      complexity: 3,
      cognitive_weight: 0,
      checklist: [{ title: 'Собрать артефакты' }, { title: 'Опубликовать', description: 'Тег и changelog' }],
    });
    expect(created.success).toBe(true);
    if (!created.success) return;
    expect(created.updated).toBe(false);
    expect(created.template).toMatchObject({
      name: 'Release checklist',
      description: 'Релизный шаблон',
      title: 'Релиз',
      description_template: 'Подготовить релиз',
      priority: 'critical',
      tags: ['release', 'ops'],
      complexity: 3,
      cognitive_weight: 0,
      checklist: [{ title: 'Собрать артефакты' }, { title: 'Опубликовать', description: 'Тег и changelog' }],
    });
    const row = (mocks.supabase as any).tables.task_templates.find((item: any) => item.id === created.template.id);
    expect(row).toMatchObject({ workspace_id: 'ws-1', created_by: 'w1', updated_by: 'w1', is_archived: false });

    const updated = await createTaskTemplate({
      key: KEY_ADMIN,
      template_id: 'tpl1',
      name: 'Bug report v2',
      description: null,
      title: 'Новый баг',
      priority: 'low',
      tags: [],
      complexity: null,
      checklist: [],
    });
    expect(updated.success).toBe(true);
    if (!updated.success) return;
    expect(updated.updated).toBe(true);
    expect(updated.template).toMatchObject({
      id: 'tpl1',
      name: 'Bug report v2',
      description: null,
      title: 'Новый баг',
      priority: 'low',
      tags: [],
      complexity: null,
      cognitive_weight: 1,
      checklist: [],
    });
  });

  it('enforces owner/admin and active human actor', async () => {
    await expect(
      createTaskTemplate({ key: KEY_MEMBER, name: 'X', title: 'T' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createTaskTemplate({ key: KEY_ADMIN_NO_OWNER, name: 'X', title: 'T' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createTaskTemplate({ key: KEY_ASSISTANT_ADMIN, actor_worker_id: 'w4', name: 'X', title: 'T' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createTaskTemplate({ key: KEY_ASSISTANT_ADMIN, actor_worker_id: 'w2', name: 'X', title: 'T' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createTaskTemplate({ key: KEY_ASSISTANT_ADMIN, actor_worker_id: 'w5', name: 'X', title: 'T' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
  });

  it('validates fields and duplicate names', async () => {
    const admin = { key: KEY_ADMIN };
    await expect(createTaskTemplate({ ...admin, title: 'T' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: '', title: 'T' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'x'.repeat(121), title: 'T' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', description: 'd'.repeat(501) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', description_template: 'd'.repeat(20001) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', priority: 'urgent' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', tags: Array.from({ length: 51 }, () => 't') })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', tags: [''] })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', complexity: 4 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'X', title: 'T', cognitive_weight: 4 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createTaskTemplate({ ...admin, name: 'X', title: 'T', checklist: Array.from({ length: 11 }, () => ({ title: 'a' })) }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createTaskTemplate({ ...admin, name: 'X', title: 'T', checklist: [{ title: 'a', extra: 1 }] }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createTaskTemplate({ ...admin, name: 'X', title: 'T', checklist: [{ title: '' }] }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createTaskTemplate({ ...admin, name: 'X', title: 'T', checklist: [{ title: 'a', description: 'd'.repeat(5001) }] }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createTaskTemplate({ ...admin, name: 'bug report', title: 'T' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createTaskTemplate({ ...admin, template_id: 'missing', name: 'Y' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    // переименование в имя другого активного шаблона
    await createTaskTemplate({ ...admin, name: 'Second', title: 'T2' });
    await expect(
      createTaskTemplate({ ...admin, template_id: 'tpl1', name: 'second' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });
});

describe('apply_task_template', () => {
  it('applies via MCP with quota/audit and maps RPC args', async () => {
    const { rpcCalls } = setupSupabase();
    const res = await applyTaskTemplate({
      key: KEY_AGENT,
      agentName: 'Agent',
      template_id: 'tpl1',
      title: 'Переопределённый заголовок',
      assignee: 'agent::Bot',
      deadline: '2027-02-01T10:00:00+03:00',
      sprint_id: 'sp1',
      column: 'in_progress',
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.task).toMatchObject({ id: 'task-1', full_id: 'ONIT-42', title: 'Переопределённый заголовок' });
    expect(res.subtasks).toEqual([{ id: 'sub-1', subtask_index: 1, title: 'Шаг 1', column: 'backlog' }]);
    expect(mocks.requireAgentWorker).toHaveBeenCalledWith('Agent', 'ws-1');
    expect(mocks.quota).toHaveBeenCalledWith('ws-1', 'Agent');
    expect(mocks.logEvent).toHaveBeenCalledWith(
      'ws-1',
      'Agent',
      'apply_task_template',
      'task-1',
      expect.stringContaining('Bug report'),
      { template_id: 'tpl1', subtasks: 1, column: 'in_progress' },
      null,
    );
    expect(rpcCalls).toEqual([
      {
        fn: 'create_task_from_template',
        args: {
          p_workspace_id: 'ws-1',
          p_title: 'Переопределённый заголовок',
          p_description: 'Описание бага',
          p_priority: 'high',
          p_tags: ['bug'],
          p_complexity: 2,
          p_cognitive_weight: 1,
          p_column: 'in_progress',
          p_created_by: 'agent-w',
          p_assigned_to: 'w2',
          p_deadline: '2027-02-01T07:00:00.000Z',
          p_sprint_id: 'sp1',
          p_source: 'mcp',
          p_subtasks: [{ title: 'Шаг 1', description: 'Сделать раз' }],
        },
      },
    ]);
  });

  it('applies from assistant without agent quota and requires an active human actor', async () => {
    const { rpcCalls } = setupSupabase();
    const res = await applyTaskTemplate({
      key: { ...KEY_MEMBER, keyOwnerRole: 'member' },
      agentName: 'Onitask',
      actor_worker_id: 'w3',
      template_id: 'tpl1',
    });
    expect(res.success).toBe(true);
    expect(mocks.quota).not.toHaveBeenCalled();
    expect(mocks.requireAgentWorker).not.toHaveBeenCalled();
    expect(rpcCalls[0].args).toMatchObject({
      p_title: 'Баг: ',
      p_column: 'backlog',
      p_created_by: 'w3',
      p_assigned_to: null,
      p_source: 'bot',
    });
    await expect(
      applyTaskTemplate({ key: KEY_MEMBER, actor_worker_id: 'w4', template_id: 'tpl1' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      applyTaskTemplate({ key: KEY_MEMBER, actor_worker_id: 'w2', template_id: 'tpl1' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
  });

  it('validates arguments, template, assignee and maps RPC errors', async () => {
    await expect(applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1', title: '' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1', assignee: 'nobody' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1', deadline: 'bad' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1', column: 'done' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl2' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl3' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });

    setupSupabase({ rpcError: { message: 'invalid_sprint' } });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1' }),
    ).rejects.toMatchObject({ type: 'invalid_params', message: expect.stringContaining('Sprint') });

    setupSupabase({ rpcError: { message: 'boom' } });
    const error = await applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1' }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });

    setupSupabase({ rpcError: { message: 'invalid_created_by' } });
    await expect(
      applyTaskTemplate({ key: KEY_AGENT, agentName: 'Agent', template_id: 'tpl1' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
  });
});
