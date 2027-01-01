import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ supabase: null as any, topUp: vi.fn() }));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});
vi.mock('../../lib/server/calendarRecurrence', () => ({
  topUpProfileRecurrences: mocks.topUp,
}));

import {
  createCalendarEvent,
  deleteCalendarEvent,
  getCalendarConnectionStatus,
  listCalendarEvents,
  updateCalendarEvent,
  updateCalendarReminder,
} from '../../lib/domain/agent/calendarTools';
import { DomainError } from '../../lib/shared/errors';

const KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: 'w1',
  keyOwnerRole: 'member',
};

const WORKERS = [
  { id: 'w1', workspace_id: 'ws-1', source_id: 'p1', type: 'human', is_active: true },
  { id: 'w2', workspace_id: 'ws-1', source_id: 'agent::Bot', type: 'agent', is_active: true },
  { id: 'w3', workspace_id: 'ws-1', source_id: 'p3', type: 'human', is_active: false },
  { id: 'w4', workspace_id: 'ws-2', source_id: 'p4', type: 'human', is_active: true },
];

function seedEvents() {
  return [
    {
      id: 'ev1',
      profile_id: 'p1',
      provider: 'manual',
      remote_event_id: 'local:ev1',
      title: 'Встреча команды',
      description: 'Обсудить отчёт',
      start_at: '2027-01-16T09:00:00.000Z',
      end_at: '2027-01-16T10:00:00.000Z',
      is_all_day: false,
      connection_id: null,
      reminder_minutes_before: 15,
      recurrence_rule: null,
      recurrence_master_id: null,
      created_at: '2027-01-01T00:00:00.000Z',
      updated_at: '2027-01-01T00:00:00.000Z',
    },
    {
      id: 'ev2',
      profile_id: 'p1',
      provider: 'yandex',
      remote_event_id: 'yandex-1',
      title: 'Синк с провайдером',
      description: null,
      start_at: '2027-01-16T11:00:00.000Z',
      end_at: '2027-01-16T12:00:00.000Z',
      is_all_day: false,
      connection_id: 'c1',
      reminder_minutes_before: null,
      recurrence_rule: null,
      recurrence_master_id: null,
      created_at: '2027-01-01T00:00:00.000Z',
      updated_at: '2027-01-01T00:00:00.000Z',
    },
    {
      id: 'ev3',
      profile_id: 'p1',
      provider: 'manual',
      remote_event_id: 'local:ev3',
      title: 'Вне диапазона',
      description: null,
      start_at: '2027-02-10T09:00:00.000Z',
      end_at: '2027-02-10T10:00:00.000Z',
      is_all_day: false,
      connection_id: null,
      reminder_minutes_before: null,
    },
    {
      id: 'ev4',
      profile_id: 'p2',
      provider: 'manual',
      remote_event_id: 'local:ev4',
      title: 'Чужое событие',
      description: null,
      start_at: '2027-01-16T13:00:00.000Z',
      end_at: '2027-01-16T14:00:00.000Z',
      is_all_day: false,
      connection_id: null,
      reminder_minutes_before: null,
    },
    {
      id: 'ev5',
      profile_id: 'p1',
      provider: 'manual',
      remote_event_id: 'local:ev5',
      title: 'Отчёт и планирование',
      description: null,
      start_at: '2027-01-16T15:00:00.000Z',
      end_at: '2027-01-16T16:00:00.000Z',
      is_all_day: false,
      connection_id: null,
      reminder_minutes_before: null,
    },
  ];
}

function seedConnections() {
  return [
    { id: 'c1', profile_id: 'p1', provider: 'yandex', provider_account_email: 'u@example.com', is_active: true, connected_at: '2027-01-01T00:00:00.000Z', last_sync_at: '2027-01-02T00:00:00.000Z', color_index: 0, oauth_tokens_b64: 'SECRET_TOKENS', caldav_password_b64: 'SECRET_PASSWORD' },
    { id: 'c2', profile_id: 'p1', provider: 'outlook', provider_account_email: 'old@example.com', is_active: false, connected_at: '2026-12-01T00:00:00.000Z', last_sync_at: null, color_index: 1 },
    { id: 'c3', profile_id: 'p2', provider: 'yandex', provider_account_email: 'other@example.com', is_active: true, connected_at: '2027-01-01T00:00:00.000Z', last_sync_at: null, color_index: 0 },
  ];
}

function setupSupabase(options: {
  events?: Array<Record<string, unknown>>;
  connections?: Array<Record<string, unknown>>;
  workers?: Array<Record<string, unknown>>;
  errorTable?: string;
} = {}) {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    workers: (options.workers ?? WORKERS).map((row) => ({ ...row })),
    calendar_events: (options.events ?? seedEvents()).map((row) => ({ ...row })),
    calendar_connections: (options.connections ?? seedConnections()).map((row) => ({ ...row })),
  };
  let seq = 0;
  const from = vi.fn((table: string) => {
    const state = {
      type: 'select' as 'select' | 'insert' | 'update' | 'delete',
      payload: null as Record<string, unknown> | null,
      filters: [] as Array<[string, string, unknown]>,
      order: null as { column: string; ascending: boolean } | null,
      limitN: null as number | null,
      single: null as 'maybe' | 'single' | null,
    };
    const matches = (row: Record<string, unknown>) =>
      state.filters.every(([op, column, value]) => {
        if (op === 'eq') return row[column] === value;
        const rowTime = Date.parse(String(row[column] ?? ''));
        const valTime = Date.parse(String(value));
        if (!Number.isFinite(rowTime) || !Number.isFinite(valTime)) return false;
        return op === 'lt' ? rowTime < valTime : rowTime > valTime;
      });
    const execute = () => {
      if (options.errorTable === table) return { data: null, error: { message: 'boom' } };
      const rows = tables[table] ?? [];
      if (state.type === 'insert') {
        seq += 1;
        const created = {
          id: 'gen-' + seq,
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
        if (state.single === 'maybe') return { data: data[0] ?? null, error: null };
        if (state.single === 'single') return { data: data[0] ?? null, error: null };
        return { data, error: null };
      }
      if (state.type === 'delete') {
        const targets = rows.filter(matches);
        for (const target of targets) {
          const index = rows.indexOf(target);
          if (index >= 0) rows.splice(index, 1);
        }
        return { data: null, error: null };
      }
      let out = rows.filter(matches).map((row) => ({ ...row }));
      if (state.order) {
        const { column, ascending } = state.order;
        out = out.sort((a, b) =>
          (String(a[column] ?? '') < String(b[column] ?? '') ? -1 : 1) * (ascending ? 1 : -1),
        );
      }
      if (state.limitN !== null) out = out.slice(0, state.limitN);
      if (state.single === 'maybe') return { data: out[0] ?? null, error: null };
      if (state.single === 'single') return { data: out[0] ?? null, error: null };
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
      delete() {
        state.type = 'delete';
        return api;
      },
      eq(column: string, value: unknown) {
        state.filters.push(['eq', column, value]);
        return api;
      },
      lt(column: string, value: unknown) {
        state.filters.push(['lt', column, value]);
        return api;
      },
      gt(column: string, value: unknown) {
        state.filters.push(['gt', column, value]);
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
  return { from, tables };
}

beforeEach(() => {
  mocks.topUp.mockReset();
  mocks.topUp.mockResolvedValue(undefined);
  mocks.supabase = setupSupabase();
});

const FROM = '2027-01-15T00:00:00.000Z';
const TO = '2027-01-18T00:00:00.000Z';

describe('calendar: fail-closed owner resolution and validation', () => {
  it('requires an active human owner of the key', async () => {
    await expect(listCalendarEvents({ key: { ...KEY, keyOwnerWorkerId: null }, from: FROM, to: TO })).rejects.toMatchObject({ type: 'forbidden' });
    await expect(listCalendarEvents({ key: { ...KEY, keyOwnerWorkerId: 'w2' }, from: FROM, to: TO })).rejects.toMatchObject({ type: 'forbidden' });
    await expect(listCalendarEvents({ key: { ...KEY, keyOwnerWorkerId: 'w3' }, from: FROM, to: TO })).rejects.toMatchObject({ type: 'forbidden' });
    await expect(listCalendarEvents({ key: { ...KEY, keyOwnerWorkerId: 'w4' }, from: FROM, to: TO })).rejects.toMatchObject({ type: 'forbidden' });
    await expect(createCalendarEvent({ key: { ...KEY, keyOwnerWorkerId: null }, title: 'X', start_at: FROM, end_at: TO })).rejects.toMatchObject({ type: 'forbidden' });
    expect(mocks.topUp).not.toHaveBeenCalled();
  });

  it('validates list arguments', async () => {
    await expect(listCalendarEvents({ key: KEY })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: 'bad', to: TO })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: TO, to: FROM })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: '2026-01-01', to: '2027-01-18' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: FROM, to: TO, query: 'x'.repeat(201) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: FROM, to: TO, provider: 'google' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: FROM, to: TO, limit: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(listCalendarEvents({ key: KEY, from: FROM, to: TO, limit: 51 })).rejects.toMatchObject({ type: 'invalid_params' });
    expect(mocks.topUp).not.toHaveBeenCalled();
  });
});

describe('calendar: read', () => {
  it('lists only own profile events in the range with compact fields', async () => {
    const res = await listCalendarEvents({ key: KEY, from: FROM, to: TO });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.timezone).toBe('UTC');
    expect(res.from).toBe(FROM);
    expect(res.to).toBe(TO);
    expect((res.events as any[]).map((event) => event.id)).toEqual(['ev1', 'ev2', 'ev5']);
    expect(res.total).toBe(3);
    expect(res.truncated).toBe(false);
    expect((res.events as any[])[0]).toMatchObject({
      id: 'ev1',
      title: 'Встреча команды',
      provider: 'manual',
      connection_id: null,
      reminder_minutes_before: 15,
      is_all_day: false,
    });
    expect(mocks.topUp).toHaveBeenCalledWith(mocks.supabase, 'p1');
  });

  it('filters by query, provider and limit', async () => {
    const byQuery = await listCalendarEvents({ key: KEY, from: FROM, to: TO, query: 'ОТЧЁТ' });
    expect(byQuery.success).toBe(true);
    if (byQuery.success) expect((byQuery.events as any[]).map((event) => event.id)).toEqual(['ev1', 'ev5']);
    const manual = await listCalendarEvents({ key: KEY, from: FROM, to: TO, provider: 'manual' });
    if (manual.success) expect((manual.events as any[]).map((event) => event.id)).toEqual(['ev1', 'ev5']);
    const limited = await listCalendarEvents({ key: KEY, from: FROM, to: TO, limit: 2 });
    if (limited.success) {
      expect((limited.events as any[]).map((event) => event.id)).toEqual(['ev1', 'ev2']);
      expect(limited.truncated).toBe(true);
      expect(limited.total).toBe(2);
    }
  });

  it('continues when topUp fails and wraps DB errors', async () => {
    mocks.topUp.mockRejectedValueOnce(new Error('topup down'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await listCalendarEvents({ key: KEY, from: FROM, to: TO });
    expect(res.success).toBe(true);
    warnSpy.mockRestore();

    mocks.supabase = setupSupabase({ errorTable: 'calendar_events' });
    const error = await listCalendarEvents({ key: KEY, from: FROM, to: TO }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });
  });

  it('returns active connections without secrets', async () => {
    const res = await getCalendarConnectionStatus({ key: KEY });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.local_events_supported).toBe(true);
    expect(res.external_events_read_only).toBe(true);
    const connections = res.connections as Array<Record<string, unknown>>;
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      id: 'c1',
      provider: 'yandex',
      account: 'u@example.com',
      last_sync_at: '2027-01-02T00:00:00.000Z',
    });
    expect(JSON.stringify(connections)).not.toContain('SECRET');
  });
});

describe('calendar: local events CRUD', () => {
  it('creates a manual event for the owner profile and normalizes dates', async () => {
    const res = await createCalendarEvent({
      key: KEY,
      title: '  Созвон  ',
      description: '  План  ',
      start_at: '2027-01-16T12:00:00+03:00',
      end_at: '2027-01-16T13:30:00+03:00',
      reminder_minutes_before: 15,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const event = res.event as Record<string, unknown>;
    expect(event).toMatchObject({
      title: 'Созвон',
      description: 'План',
      start_at: '2027-01-16T09:00:00.000Z',
      end_at: '2027-01-16T10:30:00.000Z',
      provider: 'manual',
      reminder_minutes_before: 15,
      is_all_day: false,
    });
    const stored = (mocks.supabase as any).tables.calendar_events.find((row: any) => row.id === event.id);
    expect(stored).toMatchObject({
      profile_id: 'p1',
      provider: 'manual',
      remote_event_id: 'local:' + event.id,
      connection_id: null,
      created_by: 'p1',
      updated_by: 'p1',
      recurrence_rule: null,
    });
  });

  it('defaults reminder to null and validates create arguments', async () => {
    const res = await createCalendarEvent({ key: KEY, title: 'Без напоминания', start_at: FROM, end_at: '2027-01-15T01:00:00.000Z' });
    expect(res.success).toBe(true);
    if (res.success) expect((res.event as any).reminder_minutes_before).toBeNull();

    const base = { key: KEY, title: 'X', start_at: FROM, end_at: '2027-01-15T01:00:00.000Z' };
    await expect(createCalendarEvent({ ...base, title: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, title: 'x'.repeat(201) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, description: 'd'.repeat(2001) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, end_at: FROM })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createCalendarEvent({ ...base, end_at: new Date(Date.parse(FROM) + 32 * 86400000).toISOString() }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, reminder_minutes_before: -1 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, reminder_minutes_before: 1441 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, reminder_minutes_before: 1.5 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createCalendarEvent({ ...base, is_all_day: 'yes' })).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('updates only local events and validates the resulting range', async () => {
    const ok = await updateCalendarEvent({
      key: KEY,
      event_id: 'ev1',
      title: 'Новое название',
      description: null,
      reminder_minutes_before: null,
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.event).toMatchObject({
        id: 'ev1',
        title: 'Новое название',
        description: null,
        reminder_minutes_before: null,
      });
    }
    const moved = await updateCalendarEvent({
      key: KEY,
      event_id: 'ev1',
      start_at: '2027-01-16T08:00:00.000Z',
    });
    expect(moved.success).toBe(true);
    if (moved.success) expect((moved.event as any).start_at).toBe('2027-01-16T08:00:00.000Z');

    await expect(updateCalendarEvent({ key: KEY, event_id: 'ev1' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      updateCalendarEvent({ key: KEY, event_id: 'ev1', start_at: '2027-01-16T11:00:00.000Z' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      updateCalendarEvent({ key: KEY, event_id: 'ev1', end_at: '2027-01-16T07:00:00.000Z' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      updateCalendarEvent({ key: KEY, event_id: 'ev2', title: 'Нельзя' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      updateCalendarEvent({ key: KEY, event_id: 'ev4', title: 'Чужое' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      updateCalendarEvent({ key: KEY, event_id: 'missing', title: 'Нет' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('updates and clears reminders only for local events', async () => {
    const set = await updateCalendarReminder({ key: KEY, event_id: 'ev1', reminder_minutes_before: 30 });
    expect(set).toEqual({ success: true, event_id: 'ev1', reminder_minutes_before: 30 });
    expect(((mocks.supabase as any).tables.calendar_events.find((row: any) => row.id === 'ev1'))?.reminder_minutes_before).toBe(30);
    const cleared = await updateCalendarReminder({ key: KEY, event_id: 'ev1', reminder_minutes_before: null });
    expect(cleared).toEqual({ success: true, event_id: 'ev1', reminder_minutes_before: null });
    await expect(updateCalendarReminder({ key: KEY, event_id: 'ev2', reminder_minutes_before: 10 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(updateCalendarReminder({ key: KEY, event_id: 'ev1' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(updateCalendarReminder({ key: KEY, event_id: 'ev1', reminder_minutes_before: 1441 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(updateCalendarReminder({ key: KEY, event_id: 'missing', reminder_minutes_before: 10 })).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('deletes only own local events', async () => {
    const res = await deleteCalendarEvent({ key: KEY, event_id: 'ev1' });
    expect(res).toEqual({ success: true, event_id: 'ev1', deleted: true });
    expect(((mocks.supabase as any).tables.calendar_events as any[]).some((row) => row.id === 'ev1')).toBe(false);
    await expect(deleteCalendarEvent({ key: KEY, event_id: 'ev2' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(deleteCalendarEvent({ key: KEY, event_id: 'ev4' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(deleteCalendarEvent({ key: KEY, event_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(deleteCalendarEvent({ key: KEY })).rejects.toMatchObject({ type: 'invalid_params' });
  });
});
