import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const mocks = vi.hoisted(() => ({
  supabase: null as any,
  loadAnalytics: vi.fn(),
  sendText: vi.fn(),
  sendDocument: vi.fn(),
}));

vi.mock('../../lib/supabase', () => ({ createServerClient: () => mocks.supabase }));
vi.mock('../../src/lib/server/reporting/loadBoardAnalytics', () => ({
  loadBoardAnalytics: mocks.loadAnalytics,
}));
vi.mock('../../src/lib/server/assistant/telegram', () => ({
  sendAssistantTelegramText: mocks.sendText,
  sendAssistantTelegramDocument: mocks.sendDocument,
}));

import { POST } from '../../src/app/api/reports/sweep/route';
import type { BoardAnalyticsResult } from '../../src/lib/server/reporting/loadBoardAnalytics';

const SERVICE_KEY = 'test-service-key';
const ORIGINAL_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const MINIMAL_DEFINITION = { schema_version: 1, sections: [{ type: 'kpi_row', metrics: ['wip'] }] };

const ANALYTICS: BoardAnalyticsResult = {
  workspace_id: 'ws-1',
  generated_at: '2027-01-15T10:00:00.000Z',
  timezone: 'UTC',
  data_as_of: '2027-01-15T10:00:00.000Z',
  period: {
    type: 'last_7_days',
    from: '2027-01-09T00:00:00.000Z',
    to: '2027-01-16T00:00:00.000Z',
    label: 'Последние 7 дней (UTC)',
    sprint_id: null,
  },
  comparison_period: null,
  metrics: { wip: { value: 3, unit: 'tasks' } },
  comparison: null,
  groups: null,
  warnings: [],
  definitions: {},
};

function scheduleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    workspace_id: 'ws-1',
    report_id: 'r1',
    chat_id: 123,
    message_thread_id: 77,
    format: 'chat',
    frequency: 'daily',
    day_of_week: null,
    day_of_month: null,
    time_of_day: '09:00',
    timezone: 'UTC',
    enabled: true,
    attempts: 0,
    next_run_at: '2027-01-15T09:00:00.000Z',
    ...overrides,
  };
}

function createSweepSupabase(options: {
  claimed?: any[];
  claimError?: unknown;
  reports?: any[];
  chats?: any[];
}) {
  const updates: Array<Record<string, unknown>> = [];
  const tables: Record<string, any[]> = {
    report_definitions: options.reports ?? [
      { id: 'r1', workspace_id: 'ws-1', name: 'Общий отчёт', definition: MINIMAL_DEFINITION, is_archived: false },
    ],
    workspace_telegram_chats: options.chats ?? [
      { chat_id: 123, workspace_id: 'ws-1', is_active: true },
    ],
  };
  function builder(table: string) {
    const state = {
      type: 'select' as 'select' | 'update',
      payload: null as Record<string, unknown> | null,
      filters: [] as Array<[string, unknown]>,
      single: false,
    };
    const matches = (row: Record<string, unknown>) =>
      state.filters.every(([key, value]) => row[key] === value);
    const execute = () => {
      if (state.type === 'update') {
        updates.push({ table, ...(state.payload ?? {}) });
        return { data: null, error: null };
      }
      const rows = (tables[table] ?? []).filter(matches);
      if (state.single) return { data: rows[0] ?? null, error: null };
      return { data: rows, error: null };
    };
    const api: any = {
      select() {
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
      maybeSingle() {
        state.single = true;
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
  return {
    updates,
    rpc: vi.fn(async () => ({
      data: options.claimed ?? [],
      error: options.claimError ?? null,
    })),
    from: (table: string) => builder(table),
  };
}

function makeRequest(authorization?: string) {
  const headers: Record<string, string> = {};
  if (authorization) headers.authorization = authorization;
  return POST(
    new Request('http://localhost/api/reports/sweep', { method: 'POST', headers }) as any,
  );
}

beforeEach(() => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
  mocks.loadAnalytics.mockReset();
  mocks.loadAnalytics.mockResolvedValue(ANALYTICS);
  mocks.sendText.mockReset();
  mocks.sendText.mockResolvedValue({ messageId: 1 });
  mocks.sendDocument.mockReset();
  mocks.sendDocument.mockResolvedValue({ messageId: 2 });
});

afterAll(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = ORIGINAL_KEY;
});

describe('reports sweep: auth and claim', () => {
  it('rejects missing or wrong Bearer token', async () => {
    mocks.supabase = createSweepSupabase({ claimed: [] });
    const missing = await makeRequest();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ success: false, error: 'unauthorized' });
    const wrong = await makeRequest('Bearer wrong-key');
    expect(wrong.status).toBe(401);
    expect(mocks.supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns 500 claim_failed when the claim RPC fails', async () => {
    mocks.supabase = createSweepSupabase({ claimed: [], claimError: { message: 'boom' } });
    const response = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, error: 'claim_failed' });
  });
});

describe('reports sweep: delivery', () => {
  it('delivers a chat report and advances next_run_at', async () => {
    mocks.supabase = createSweepSupabase({ claimed: [scheduleRow()] });
    const response = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      success: true,
      processed: 1,
      results: [{ id: 's1', status: 'sent' }],
    });
    expect(mocks.supabase.rpc).toHaveBeenCalledWith('claim_due_report_schedules', { p_limit: 3 });
    expect(mocks.loadAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        metrics: ['wip'],
        compare: null,
        group_by: null,
        now: expect.any(Date),
      }),
    );
    expect(mocks.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 123,
        messageThreadId: 77,
        text: expect.stringContaining('В работе: 3'),
      }),
    );
    expect(mocks.sendDocument).not.toHaveBeenCalled();
    expect(mocks.supabase.updates).toHaveLength(1);
    const update = mocks.supabase.updates[0];
    expect(update).toMatchObject({
      last_status: 'sent',
      last_error: null,
      attempts: 0,
      processing_started_at: null,
    });
    // отмена расписания во время рендера не должна откатываться
    expect(update.enabled).toBeUndefined();
    expect(typeof update.last_run_at).toBe('string');
    expect(typeof update.next_run_at).toBe('string');
    expect(Date.parse(String(update.next_run_at))).toBeGreaterThan(Date.parse(String(update.last_run_at)));
  });

  it('delivers an xlsx report as a Telegram document', async () => {
    mocks.supabase = createSweepSupabase({
      claimed: [scheduleRow({ format: 'xlsx', message_thread_id: null })],
    });
    const response = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ results: [{ id: 's1', status: 'sent' }] });
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.sendDocument).toHaveBeenCalledTimes(1);
    const args = mocks.sendDocument.mock.calls[0][0];
    expect(args.chatId).toBe(123);
    expect(args.messageThreadId).toBeNull();
    expect(args.file.filename).toMatch(/\.xlsx$/);
    expect(args.file.mimeType).toContain('spreadsheetml');
    expect(args.caption).toBe('Общий отчёт');
    expect(mocks.supabase.updates[0]).toMatchObject({ last_status: 'sent', attempts: 0 });
  });

  it('disables the schedule when the report is missing or archived', async () => {
    mocks.supabase = createSweepSupabase({
      claimed: [scheduleRow()],
      reports: [{ id: 'r1', workspace_id: 'ws-1', name: 'Архив', definition: MINIMAL_DEFINITION, is_archived: true }],
    });
    const response = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await response.json()).toMatchObject({
      results: [{ id: 's1', status: 'failed', error: 'report_not_found' }],
    });
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.supabase.updates[0]).toMatchObject({
      enabled: false,
      last_status: 'failed',
      last_error: 'report_not_found',
    });
  });

  it('retries delivery errors on the next tick and disables after 3 attempts', async () => {
    mocks.sendText.mockRejectedValueOnce(new Error('telegram_send_failed'));
    mocks.supabase = createSweepSupabase({ claimed: [scheduleRow()] });
    const first = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await first.json()).toMatchObject({
      results: [{ id: 's1', status: 'failed', error: 'telegram_send_failed' }],
    });
    const retryUpdate = mocks.supabase.updates[0];
    expect(retryUpdate).toMatchObject({
      last_status: 'failed',
      last_error: 'telegram_send_failed',
      attempts: 1,
      processing_started_at: null,
    });
    expect(retryUpdate.enabled).not.toBe(false);
    expect(Date.parse(String(retryUpdate.next_run_at)) - Date.parse(String(retryUpdate.last_run_at))).toBe(60_000);

    mocks.sendText.mockRejectedValueOnce(new Error('telegram_send_failed'));
    mocks.supabase = createSweepSupabase({ claimed: [scheduleRow({ attempts: 2 })] });
    const third = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await third.json()).toMatchObject({
      results: [{ id: 's1', status: 'failed', error: 'telegram_send_failed' }],
    });
    expect(mocks.supabase.updates[0]).toMatchObject({
      attempts: 3,
      enabled: false,
      last_status: 'failed',
    });
  });

  it('fails delivery when the target chat is inactive', async () => {
    mocks.supabase = createSweepSupabase({
      claimed: [scheduleRow()],
      chats: [{ chat_id: 123, workspace_id: 'ws-1', is_active: false }],
    });
    const response = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await response.json()).toMatchObject({
      results: [{ id: 's1', status: 'failed', error: 'chat_inactive' }],
    });
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.supabase.updates[0]).toMatchObject({ attempts: 1, last_error: 'chat_inactive' });
  });
});
