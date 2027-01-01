import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ supabase: null as any }));
vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});

import {
  cancelRecurringTask,
  createRecurringTask,
  listRecurringTasks,
} from '../../lib/domain/agent/recurringTaskTools';
import { DomainError } from '../../lib/shared/errors';

const KEY_MEMBER = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: 'w3',
  keyOwnerRole: 'member',
};
const KEY_ADMIN = { ...KEY_MEMBER, keyOwnerWorkerId: 'w1', keyOwnerRole: 'admin' };
const KEY_ADMIN_NO_OWNER = { ...KEY_ADMIN, keyOwnerWorkerId: null };
const KEY_ASSISTANT_ADMIN = { ...KEY_ADMIN, keyOwnerWorkerId: null };

const WORKERS = [
  { id: 'w1', workspace_id: 'ws-1', source_id: 'owner1', type: 'human', role: 'owner', is_active: true },
  { id: 'w2', workspace_id: 'ws-1', source_id: 'agent::Bot', type: 'agent', role: null, is_active: true },
  { id: 'w3', workspace_id: 'ws-1', source_id: 'member1', type: 'human', role: 'member', is_active: true },
  { id: 'w4', workspace_id: 'ws-1', source_id: 'inactive1', type: 'human', role: 'member', is_active: false },
];
const TEMPLATES = [
  { id: 'tpl1', workspace_id: 'ws-1', name: 'Daily report', is_archived: false },
  { id: 'tpl2', workspace_id: 'ws-1', name: 'Archived', is_archived: true },
  { id: 'tpl3', workspace_id: 'ws-2', name: 'Foreign', is_archived: false },
];

const NOW = new Date('2027-01-15T10:00:00.000Z');

function setupSupabase(options: { recurring?: Array<Record<string, unknown>>; errorTable?: string } = {}) {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    workers: WORKERS.map((row) => ({ ...row })),
    task_templates: TEMPLATES.map((row) => ({ ...row })),
    recurring_tasks: (options.recurring ?? []).map((row) => ({ ...row })),
  };
  let seq = 0;
  const from = vi.fn((table: string) => {
    const state = {
      type: 'select' as 'select' | 'insert' | 'update',
      payload: null as Record<string, unknown> | null,
      filters: [] as Array<[string, unknown]>,
      ins: [] as Array<[string, unknown[]]>,
      order: null as { column: string; ascending: boolean } | null,
      limitN: null as number | null,
      single: null as 'maybe' | 'single' | null,
    };
    const matches = (row: Record<string, unknown>) =>
      state.filters.every(([column, value]) => row[column] === value) &&
      state.ins.every(([column, values]) => values.includes(row[column]));
    const execute = () => {
      if (options.errorTable === table) return { data: null, error: { message: 'boom' } };
      const rows = tables[table] ?? [];
      if (state.type === 'insert') {
        seq += 1;
        const created = {
          id: 'rec-' + seq,
          created_at: '2027-01-10T00:00:00.000Z',
          updated_at: '2027-01-10T00:00:00.000Z',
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
      in(column: string, values: unknown[]) {
        state.ins.push([column, values]);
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
  mocks.supabase = { from, tables };
  return { tables };
}

beforeEach(() => {
  setupSupabase();
});

describe('create_recurring_task', () => {
  it('creates daily/weekly/monthly schedules with next_run_at in the IANA timezone', async () => {
    const daily = await createRecurringTask({
      key: KEY_ADMIN,
      template_id: 'tpl1',
      name: '  Каждый день  ',
      frequency: 'daily',
      time_of_day: '09:00',
      now: NOW,
    });
    expect(daily.success).toBe(true);
    if (!daily.success) return;
    expect(daily.recurring).toMatchObject({
      template_id: 'tpl1',
      name: 'Каждый день',
      frequency: 'daily',
      day_of_week: null,
      day_of_month: null,
      time_of_day: '09:00',
      timezone: 'UTC',
      enabled: true,
      next_run_at: '2027-01-16T09:00:00.000Z',
      attempts: 0,
      created_by: 'w1',
    });

    const weekly = await createRecurringTask({
      key: KEY_ASSISTANT_ADMIN,
      actor_worker_id: 'w1',
      template_id: 'tpl1',
      frequency: 'weekly',
      day_of_week: 1,
      time_of_day: '08:30',
      timezone: 'Europe/Moscow',
      now: NOW,
    });
    expect(weekly.success).toBe(true);
    if (weekly.success) {
      expect(weekly.recurring).toMatchObject({
        frequency: 'weekly',
        day_of_week: 1,
        timezone: 'Europe/Moscow',
        next_run_at: '2027-01-18T05:30:00.000Z',
      });
    }

    const monthly = await createRecurringTask({
      key: KEY_ADMIN,
      template_id: 'tpl1',
      frequency: 'monthly',
      day_of_month: 31,
      time_of_day: '09:00',
      now: NOW,
    });
    expect(monthly.success).toBe(true);
    if (monthly.success) {
      expect(monthly.recurring).toMatchObject({
        frequency: 'monthly',
        day_of_month: 31,
        next_run_at: '2027-01-31T09:00:00.000Z',
      });
    }
  });

  it('requires owner/admin and an active template', async () => {
    await expect(
      createRecurringTask({ key: KEY_MEMBER, template_id: 'tpl1', frequency: 'daily', time_of_day: '09:00' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createRecurringTask({ key: KEY_ADMIN_NO_OWNER, template_id: 'tpl1', frequency: 'daily', time_of_day: '09:00' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createRecurringTask({ key: KEY_ASSISTANT_ADMIN, actor_worker_id: 'w4', template_id: 'tpl1', frequency: 'daily', time_of_day: '09:00' }),
    ).rejects.toMatchObject({ type: 'forbidden' });
    await expect(
      createRecurringTask({ key: KEY_ADMIN, template_id: 'missing', frequency: 'daily', time_of_day: '09:00' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createRecurringTask({ key: KEY_ADMIN, template_id: 'tpl2', frequency: 'daily', time_of_day: '09:00' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createRecurringTask({ key: KEY_ADMIN, template_id: 'tpl3', frequency: 'daily', time_of_day: '09:00' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('validates timing, name and the 50 active limit', async () => {
    const base = { key: KEY_ADMIN, template_id: 'tpl1', frequency: 'daily', time_of_day: '09:00' };
    await expect(createRecurringTask({ ...base, template_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, name: 'x'.repeat(121) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, frequency: 'hourly' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, frequency: 'weekly' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, frequency: 'monthly' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, day_of_week: 1 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, time_of_day: '9:00' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createRecurringTask({ ...base, timezone: 'Mars/Base' })).rejects.toMatchObject({ type: 'invalid_params' });

    const many = Array.from({ length: 50 }, (_, i) => ({ id: 'r' + i, workspace_id: 'ws-1', enabled: true }));
    setupSupabase({ recurring: many });
    await expect(createRecurringTask({ ...base, now: NOW })).rejects.toMatchObject({ type: 'invalid_params' });
    expect((mocks.supabase as any).tables.recurring_tasks).toHaveLength(50);
  });
});

describe('list_recurring_tasks and cancel_recurring_task', () => {
  it('lists workspace recurring tasks with template names (participants can read)', async () => {
    setupSupabase({
      recurring: [
        { id: 'r1', workspace_id: 'ws-1', template_id: 'tpl1', frequency: 'daily', day_of_week: null, day_of_month: null, time_of_day: '09:00', timezone: 'UTC', enabled: true, next_run_at: '2027-01-16T09:00:00.000Z', attempts: 0 },
        { id: 'r2', workspace_id: 'ws-1', template_id: 'ghost', frequency: 'weekly', day_of_week: 1, day_of_month: null, time_of_day: '08:00', timezone: 'UTC', enabled: false, next_run_at: '2027-01-18T08:00:00.000Z', attempts: 2 },
        { id: 'r3', workspace_id: 'ws-2', template_id: 'tpl3', frequency: 'daily', day_of_week: null, day_of_month: null, time_of_day: '09:00', timezone: 'UTC', enabled: true, next_run_at: '2027-01-16T09:00:00.000Z', attempts: 0 },
      ],
    });
    const res = await listRecurringTasks({ key: KEY_MEMBER });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.recurring_tasks.map((task) => task.id)).toEqual(['r1', 'r2']);
    expect(res.recurring_tasks[0]).toMatchObject({
      template_name: 'Daily report',
      frequency: 'daily',
      enabled: true,
      next_run_at: '2027-01-16T09:00:00.000Z',
    });
    expect(res.recurring_tasks[1]).toMatchObject({ template_name: null, enabled: false, attempts: 2 });
  });

  it('cancels idempotently for owner/admin and scopes to workspace', async () => {
    setupSupabase({
      recurring: [
        { id: 'r1', workspace_id: 'ws-1', template_id: 'tpl1', enabled: true, frequency: 'daily', time_of_day: '09:00', timezone: 'UTC', next_run_at: '2027-01-16T09:00:00.000Z' },
        { id: 'r_other', workspace_id: 'ws-2', template_id: 'tpl3', enabled: true, frequency: 'daily', time_of_day: '09:00', timezone: 'UTC', next_run_at: '2027-01-16T09:00:00.000Z' },
      ],
    });
    await expect(cancelRecurringTask({ key: KEY_MEMBER, recurring_id: 'r1' })).rejects.toMatchObject({ type: 'forbidden' });
    const first = await cancelRecurringTask({ key: KEY_ADMIN, recurring_id: 'r1' });
    expect(first).toEqual({ success: true, recurring_id: 'r1', enabled: false });
    expect((mocks.supabase as any).tables.recurring_tasks.find((row: any) => row.id === 'r1').enabled).toBe(false);
    const second = await cancelRecurringTask({ key: KEY_ADMIN, recurring_id: 'r1' });
    expect(second.success).toBe(true);
    await expect(cancelRecurringTask({ key: KEY_ADMIN, recurring_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(cancelRecurringTask({ key: KEY_ADMIN, recurring_id: 'r_other' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(cancelRecurringTask({ key: KEY_ADMIN, recurring_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    expect((mocks.supabase as any).tables.recurring_tasks.find((row: any) => row.id === 'r_other').enabled).toBe(true);
  });

  it('wraps database errors', async () => {
    setupSupabase({ errorTable: 'recurring_tasks' });
    const error = await listRecurringTasks({ key: KEY_MEMBER }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });
  });
});
