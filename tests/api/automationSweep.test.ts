import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const mocks = vi.hoisted(() => ({ supabase: null as any }));
vi.mock('../../lib/supabase', () => ({ createServerClient: () => mocks.supabase }));

import { POST } from '../../src/app/api/automation/sweep/route';

const SERVICE_KEY = 'test-service-key';
const ORIGINAL_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function recurringRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rec-1',
    workspace_id: 'ws-1',
    template_id: 'tpl-1',
    name: 'Daily',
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
  runResult?: unknown;
  runError?: unknown;
}) {
  const updates: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    if (fn === 'claim_due_recurring_tasks') {
      return { data: options.claimed ?? [], error: options.claimError ?? null };
    }
    if (fn === 'run_recurring_task') {
      if (options.runError) return { data: null, error: options.runError };
      return {
        data: options.runResult ?? {
          ok: true,
          created: true,
          task_id: 'task-1',
          task: { id: 'task-1', full_id: 'ONIT-1' },
          subtasks: [],
        },
        error: null,
      };
    }
    return { data: null, error: null };
  });
  const updatesTable = {
    update(payload: Record<string, unknown>) {
      const api: any = {
        eq() {
          return api;
        },
        then(resolve: any, reject: any) {
          updates.push({ ...payload });
          return Promise.resolve({ data: null, error: null }).then(resolve, reject);
        },
      };
      return api;
    },
  };
  return {
    updates,
    rpcCalls,
    rpc,
    from: vi.fn((table: string) => {
      if (table !== 'recurring_tasks') throw new Error('unexpected table ' + table);
      return updatesTable;
    }),
  };
}

function makeRequest(authorization?: string) {
  const headers: Record<string, string> = {};
  if (authorization) headers.authorization = authorization;
  return POST(
    new Request('http://localhost/api/automation/sweep', { method: 'POST', headers }) as any,
  );
}

beforeEach(() => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
  mocks.supabase = createSweepSupabase({ claimed: [] });
});

afterAll(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = ORIGINAL_KEY;
});

describe('automation sweep: auth and claim', () => {
  it('rejects missing or wrong Bearer token', async () => {
    const missing = await makeRequest();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ success: false, error: 'unauthorized' });
    const wrong = await makeRequest('Bearer wrong');
    expect(wrong.status).toBe(401);
    expect(mocks.supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns 500 claim_failed when claim RPC fails', async () => {
    mocks.supabase = createSweepSupabase({ claimed: [], claimError: { message: 'boom' } });
    const res = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ success: false, error: 'claim_failed' });
  });
});

describe('automation sweep: execution', () => {
  it('runs due recurring task, writes run state and advances next_run_at', async () => {
    mocks.supabase = createSweepSupabase({ claimed: [recurringRow()] });
    const res = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      processed: 1,
      results: [{ id: 'rec-1', status: 'created', task_id: 'task-1' }],
    });
    expect(mocks.supabase.rpcCalls).toEqual([
      { fn: 'claim_due_recurring_tasks', args: { p_limit: 3 } },
      {
        fn: 'run_recurring_task',
        args: { p_recurring_id: 'rec-1', p_occurrence_at: '2027-01-15T09:00:00.000Z' },
      },
    ]);
    expect(mocks.supabase.updates).toHaveLength(1);
    const update = mocks.supabase.updates[0];
    expect(update).toMatchObject({
      last_status: 'created',
      last_error: null,
      attempts: 0,
      processing_started_at: null,
    });
    expect(update.enabled).toBeUndefined();
    expect(typeof update.next_run_at).toBe('string');
    expect(Date.parse(String(update.next_run_at))).toBeGreaterThan(Date.parse(String(update.last_run_at)));
  });

  it('treats duplicate run as success and skips disabled schedules', async () => {
    mocks.supabase = createSweepSupabase({
      claimed: [recurringRow()],
      runResult: { ok: true, created: false, reason: 'duplicate', task_id: 'task-old' },
    });
    const dup = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await dup.json()).toMatchObject({
      results: [{ id: 'rec-1', status: 'duplicate', task_id: 'task-old' }],
    });
    expect(mocks.supabase.updates[0]).toMatchObject({ last_status: 'duplicate', attempts: 0 });

    mocks.supabase = createSweepSupabase({
      claimed: [recurringRow()],
      runResult: { ok: true, created: false, reason: 'disabled' },
    });
    const skipped = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await skipped.json()).toMatchObject({ results: [{ id: 'rec-1', status: 'skipped' }] });
    expect(mocks.supabase.updates[0]).toMatchObject({ last_status: 'skipped', last_error: null, processing_started_at: null });
    expect(mocks.supabase.updates[0].enabled).toBeUndefined();
  });

  it('disables recurring task on permanent errors', async () => {
    for (const [code, expected] of [
      ['template_not_found', 'template_not_found'],
      ['creator_inactive', 'creator_inactive'],
    ]) {
      mocks.supabase = createSweepSupabase({
        claimed: [recurringRow()],
        runError: { message: 'ERROR: ' + code },
      });
      const res = await makeRequest('Bearer ' + SERVICE_KEY);
      expect(await res.json()).toMatchObject({
        results: [{ id: 'rec-1', status: 'failed', error: expected }],
      });
      expect(mocks.supabase.updates[0]).toMatchObject({
        enabled: false,
        last_status: 'failed',
        last_error: code,
        processing_started_at: null,
      });
    }
  });

  it('retries transient errors on next tick and disables after 3 attempts', async () => {
    mocks.supabase = createSweepSupabase({
      claimed: [recurringRow()],
      runError: { message: 'boom' },
    });
    const first = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await first.json()).toMatchObject({ results: [{ id: 'rec-1', status: 'failed', error: 'boom' }] });
    const retry = mocks.supabase.updates[0];
    expect(retry).toMatchObject({
      last_status: 'failed',
      last_error: 'boom',
      attempts: 1,
      processing_started_at: null,
    });
    expect(retry.enabled).not.toBe(false);
    expect(Date.parse(String(retry.next_run_at)) - Date.parse(String(retry.last_run_at))).toBe(60_000);

    mocks.supabase = createSweepSupabase({
      claimed: [recurringRow({ attempts: 2 })],
      runError: { message: 'boom' },
    });
    const third = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await third.json()).toMatchObject({ results: [{ id: 'rec-1', status: 'failed', error: 'boom' }] });
    expect(mocks.supabase.updates[0]).toMatchObject({ attempts: 3, enabled: false, last_status: 'failed' });
  });

  it('disables invalid schedules without calling run_recurring_task', async () => {
    mocks.supabase = createSweepSupabase({
      claimed: [recurringRow({ frequency: 'hourly' })],
    });
    const res = await makeRequest('Bearer ' + SERVICE_KEY);
    expect(await res.json()).toMatchObject({
      results: [{ id: 'rec-1', status: 'failed', error: 'invalid_schedule' }],
    });
    expect(mocks.supabase.rpcCalls).toEqual([
      { fn: 'claim_due_recurring_tasks', args: { p_limit: 3 } },
    ]);
    expect(mocks.supabase.updates[0]).toMatchObject({ enabled: false, last_error: 'invalid_schedule' });
  });
});
