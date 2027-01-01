import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ supabase: null as any }));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});

import { scheduleReport } from '../../lib/domain/agent/scheduleReport';
import { listReportSchedules } from '../../lib/domain/agent/listReportSchedules';
import { cancelReportSchedule } from '../../lib/domain/agent/cancelReportSchedule';
import { DomainError } from '../../lib/shared/errors';

const MINIMAL_DEFINITION = { schema_version: 1, sections: [{ type: 'kpi_row', metrics: ['wip'] }] };

function createFakeSupabase(tables: Record<string, any[]>) {
  let seq = 100;
  const rowsFor = (name: string) => {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  };
  function builder(table: string) {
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
      state.filters.every(([key, value]) => row[key] === value) &&
      state.ins.every(([key, values]) => values.includes(row[key]));
    const execute = () => {
      const rows = rowsFor(table);
      if (state.type === 'insert') {
        seq += 1;
        const created = {
          id: table + '-' + seq,
          created_at: '2027-01-01T00:00:00.000Z',
          updated_at: '2027-01-01T00:00:00.000Z',
          ...(state.payload ?? {}),
        };
        rows.push(created);
        return { data: state.single ? { ...created } : [{ ...created }], error: null };
      }
      if (state.type === 'update') {
        const targets = rows.filter(matches);
        for (const target of targets) Object.assign(target, state.payload ?? {});
        const data = targets.map((target) => ({ ...target }));
        return { data: state.single ? data[0] ?? null : data, error: null };
      }
      let out = rows.filter(matches).map((row) => ({ ...row }));
      if (state.order) {
        const { column, ascending } = state.order;
        out = out.sort((a, b) => {
          const av = String(a[column] ?? '');
          const bv = String(b[column] ?? '');
          return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
        });
      }
      if (state.limitN !== null) out = out.slice(0, state.limitN);
      if (state.single === 'maybe') return { data: out[0] ?? null, error: null };
      if (state.single === 'single') {
        return out.length ? { data: out[0], error: null } : { data: null, error: { message: 'no rows' } };
      }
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
      eq(key: string, value: unknown) {
        state.filters.push([key, value]);
        return api;
      },
      in(key: string, values: unknown[]) {
        state.ins.push([key, values]);
        return api;
      },
      order(column: string, options?: { ascending?: boolean }) {
        state.order = { column, ascending: options?.ascending !== false };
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
      then(onFulfilled: any, onRejected: any) {
        try {
          return Promise.resolve(execute()).then(onFulfilled, onRejected);
        } catch (error) {
          return Promise.reject(error).then(onFulfilled, onRejected);
        }
      },
    };
    return api;
  }
  return { tables, rowsFor, from: (name: string) => builder(name) };
}

const BASE_KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: 'w1',
  keyOwnerRole: 'member',
};
const KEY_MEMBER = BASE_KEY;
const KEY_ADMIN = { ...BASE_KEY, keyOwnerWorkerId: 'w3', keyOwnerRole: 'admin' };
const KEY_ADMIN_NO_SEND = { ...KEY_ADMIN, canSendMessages: false };
const KEY_ADMIN_NO_OWNER = { ...KEY_ADMIN, keyOwnerWorkerId: null };
const KEY_ASSISTANT_ADMIN = {
  ...BASE_KEY,
  keyOwnerWorkerId: null,
  keyOwnerRole: 'admin',
  canSendMessages: false,
};

const NOW = new Date('2027-01-15T10:00:00.000Z');

function seedTables() {
  return {
    report_definitions: [
      {
        id: 'r1',
        workspace_id: 'ws-1',
        name: 'Общий отчёт',
        definition: MINIMAL_DEFINITION,
        visibility: 'workspace',
        created_by: 'w2',
        is_archived: false,
      },
      {
        id: 'r2',
        workspace_id: 'ws-1',
        name: 'Приватный отчёт',
        definition: MINIMAL_DEFINITION,
        visibility: 'private',
        created_by: 'w2',
        is_archived: false,
      },
      {
        id: 'r_archived',
        workspace_id: 'ws-1',
        name: 'Архив',
        definition: MINIMAL_DEFINITION,
        visibility: 'workspace',
        created_by: 'w2',
        is_archived: true,
      },
      {
        id: 'r_other',
        workspace_id: 'ws-2',
        name: 'Чужая доска',
        definition: MINIMAL_DEFINITION,
        visibility: 'workspace',
        created_by: 'w2',
        is_archived: false,
      },
    ],
    workspace_telegram_chats: [
      { chat_id: 555, workspace_id: 'ws-1', is_active: true },
      { chat_id: 556, workspace_id: 'ws-1', is_active: false },
      { chat_id: 777, workspace_id: 'ws-2', is_active: true },
    ],
    report_schedules: [] as any[],
  };
}

beforeEach(() => {
  mocks.supabase = createFakeSupabase(seedTables());
});

describe('schedule_report: permissions', () => {
  it('requires owner/admin, canSendMessages and an active owner for MCP keys', async () => {
    await expect(
      scheduleReport({
        key: KEY_MEMBER,
        report_id: 'r1',
        chat_id: 555,
        frequency: 'daily',
        time_of_day: '09:00',
        now: NOW,
      }),
    ).rejects.toMatchObject({ type: 'forbidden' });

    await expect(
      scheduleReport({
        key: KEY_ADMIN_NO_SEND,
        report_id: 'r1',
        chat_id: 555,
        frequency: 'daily',
        time_of_day: '09:00',
        now: NOW,
      }),
    ).rejects.toMatchObject({ type: 'forbidden' });

    await expect(
      scheduleReport({
        key: KEY_ADMIN_NO_OWNER,
        report_id: 'r1',
        chat_id: 555,
        frequency: 'daily',
        time_of_day: '09:00',
        now: NOW,
      }),
    ).rejects.toMatchObject({ type: 'forbidden' });

    // Ассистентский путь: actor_worker_id передаётся, keyOwnerWorkerId/canSendMessages не требуются.
    const res = await scheduleReport({
      key: KEY_ASSISTANT_ADMIN,
      actor_worker_id: 'w3',
      report_id: 'r1',
      chat_id: 555,
      frequency: 'daily',
      time_of_day: '09:00',
      now: NOW,
    });
    expect(res.success).toBe(true);
    if (res.success) expect(res.schedule.created_by).toBe('w3');
  });
});

describe('schedule_report: validation and creation', () => {
  it('creates a daily UTC schedule and computes next_run_at', async () => {
    const res = await scheduleReport({
      key: KEY_ADMIN,
      report_id: 'r1',
      chat_id: 555,
      message_thread_id: 42,
      format: 'xlsx',
      frequency: 'daily',
      time_of_day: '09:00',
      now: NOW,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.schedule).toMatchObject({
      workspace_id: 'ws-1',
      report_id: 'r1',
      chat_id: 555,
      message_thread_id: 42,
      format: 'xlsx',
      frequency: 'daily',
      day_of_week: null,
      day_of_month: null,
      time_of_day: '09:00',
      timezone: 'UTC',
      enabled: true,
      next_run_at: '2027-01-16T09:00:00.000Z',
      attempts: 0,
      created_by: 'w3',
    });
    const row = mocks.supabase.rowsFor('report_schedules')[0];
    expect(row).toMatchObject({
      workspace_id: 'ws-1',
      report_id: 'r1',
      chat_id: 555,
      format: 'xlsx',
      frequency: 'daily',
      timezone: 'UTC',
      enabled: true,
      next_run_at: '2027-01-16T09:00:00.000Z',
      created_by: 'w3',
    });
  });

  it('stores weekly/monthly fields and IANA timezone', async () => {
    const weekly = await scheduleReport({
      key: KEY_ADMIN,
      report_id: 'r1',
      chat_id: 555,
      format: 'chat',
      frequency: 'weekly',
      day_of_week: 1,
      time_of_day: '08:30',
      timezone: 'Europe/Moscow',
      now: NOW,
    });
    expect(weekly.success).toBe(true);
    if (weekly.success) {
      expect(weekly.schedule).toMatchObject({
        frequency: 'weekly',
        day_of_week: 1,
        day_of_month: null,
        time_of_day: '08:30',
        timezone: 'Europe/Moscow',
        format: 'chat',
      });
      // 2027-01-15 10:00Z = 13:00 MSK Friday → next Monday 08:30 MSK = 05:30Z
      expect(weekly.schedule.next_run_at).toBe('2027-01-18T05:30:00.000Z');
    }
    const monthly = await scheduleReport({
      key: KEY_ADMIN,
      report_id: 'r1',
      chat_id: 555,
      frequency: 'monthly',
      day_of_month: 31,
      time_of_day: '09:00',
      now: NOW,
    });
    expect(monthly.success).toBe(true);
    if (monthly.success) {
      expect(monthly.schedule).toMatchObject({ frequency: 'monthly', day_of_month: 31, day_of_week: null });
      expect(monthly.schedule.next_run_at).toBe('2027-01-31T09:00:00.000Z');
    }
  });

  it('rejects invalid arguments, private/archived reports and chats', async () => {
    const base = {
      key: KEY_ADMIN,
      report_id: 'r1',
      chat_id: 555,
      frequency: 'daily',
      time_of_day: '09:00',
      now: NOW,
    };
    await expect(scheduleReport({ ...base, report_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, chat_id: '555' as any })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, message_thread_id: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, format: 'pptx' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, frequency: 'weekly' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, frequency: 'monthly' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, time_of_day: '9:00' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, timezone: 'Mars/Base' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, report_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, report_id: 'r_archived' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, report_id: 'r_other' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, key: KEY_MEMBER, report_id: 'r2' })).rejects.toMatchObject({ type: 'forbidden' });
    // admin видит приватный отчёт
    const adminPrivate = await scheduleReport({ ...base, report_id: 'r2' });
    expect(adminPrivate.success).toBe(true);
    await expect(scheduleReport({ ...base, chat_id: 556 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, chat_id: 777 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(scheduleReport({ ...base, chat_id: 999 })).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('enforces the 50 active schedules limit', async () => {
    const tables = seedTables();
    tables.report_schedules = Array.from({ length: 50 }, (_, i) => ({
      id: 's' + i,
      workspace_id: 'ws-1',
      report_id: 'r1',
      enabled: true,
      next_run_at: '2027-01-16T09:00:00.000Z',
    }));
    mocks.supabase = createFakeSupabase(tables);
    await expect(
      scheduleReport({
        key: KEY_ADMIN,
        report_id: 'r1',
        chat_id: 555,
        frequency: 'daily',
        time_of_day: '09:00',
        now: NOW,
      }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    expect(mocks.supabase.rowsFor('report_schedules')).toHaveLength(50);
  });
});

describe('list_report_schedules and cancel_report_schedule', () => {
  it('lists only workspace schedules and resolves report names (owner/admin)', async () => {
    const tables = seedTables();
    tables.report_schedules = [
      { id: 's1', workspace_id: 'ws-1', report_id: 'r1', chat_id: 555, format: 'chat', frequency: 'daily', time_of_day: '09:00', timezone: 'UTC', enabled: true, next_run_at: '2027-01-16T09:00:00.000Z' },
      { id: 's2', workspace_id: 'ws-1', report_id: 'r2', chat_id: 555, format: 'pdf', frequency: 'weekly', day_of_week: 1, time_of_day: '08:00', timezone: 'UTC', enabled: false, next_run_at: '2027-01-18T08:00:00.000Z' },
      { id: 's3', workspace_id: 'ws-2', report_id: 'r_other', chat_id: 777, format: 'chat', frequency: 'daily', time_of_day: '09:00', timezone: 'UTC', enabled: true, next_run_at: '2027-01-16T09:00:00.000Z' },
    ];
    mocks.supabase = createFakeSupabase(tables);
    await expect(listReportSchedules({ key: KEY_MEMBER })).rejects.toMatchObject({ type: 'forbidden' });
    const all = await listReportSchedules({ key: KEY_ADMIN });
    expect(all.success).toBe(true);
    if (!all.success) return;
    expect(all.schedules.map((schedule) => schedule.id)).toEqual(['s1', 's2']);
    expect(all.schedules[0]).toMatchObject({
      report_name: 'Общий отчёт',
      chat_id: 555,
      frequency: 'daily',
      enabled: true,
    });
    expect(all.schedules[1]).toMatchObject({ report_name: 'Приватный отчёт', enabled: false });
    const filtered = await listReportSchedules({ key: KEY_ADMIN, report_id: 'r2' });
    expect(filtered.success && filtered.schedules.map((schedule) => schedule.id)).toEqual(['s2']);
    await expect(listReportSchedules({ key: KEY_ADMIN, report_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('cancels a schedule idempotently and scopes to workspace', async () => {
    const tables = seedTables();
    tables.report_schedules = [
      { id: 's1', workspace_id: 'ws-1', report_id: 'r1', enabled: true },
      { id: 's_other', workspace_id: 'ws-2', report_id: 'r_other', enabled: true },
    ];
    mocks.supabase = createFakeSupabase(tables);
    await expect(cancelReportSchedule({ key: KEY_MEMBER, schedule_id: 's1' })).rejects.toMatchObject({ type: 'forbidden' });
    const first = await cancelReportSchedule({ key: KEY_ADMIN, schedule_id: 's1' });
    expect(first.success).toBe(true);
    expect(mocks.supabase.rowsFor('report_schedules')[0].enabled).toBe(false);
    const second = await cancelReportSchedule({ key: KEY_ADMIN, schedule_id: 's1' });
    expect(second.success).toBe(true);
    await expect(cancelReportSchedule({ key: KEY_ADMIN, schedule_id: 's_other' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(cancelReportSchedule({ key: KEY_ADMIN, schedule_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    expect(mocks.supabase.rowsFor('report_schedules')[1].enabled).toBe(true);
  });
});
