import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ supabase: null as any, loadAnalytics: vi.fn() }));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});
vi.mock('../../src/lib/server/reporting/loadBoardAnalytics', () => ({
  loadBoardAnalytics: mocks.loadAnalytics,
}));

import {
  getActiveSprint,
  getSprintReport,
  getSprints,
  suggestSprintScope,
} from '../../lib/domain/agent/sprintTools';
import { DomainError } from '../../lib/shared/errors';

const KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: null,
  keyOwnerRole: null,
};

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = new Date();
const NOW_MS = NOW.getTime();
const iso = (days: number, hours = 0) => new Date(NOW_MS + days * DAY + hours * HOUR).toISOString();
const pad = (value: number) => String(value).padStart(2, '0');
const dateOnly = (days: number) => {
  const d = new Date(NOW_MS + days * DAY);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
};

const SETTINGS = {
  story_points_config: { enabled: true, sprint_enabled: true, values: [1, 2, 3, 5, 8], hours_per_sp: {} },
  flow_config: {},
};

function makeSprints() {
  return [
    { id: 'sp-active', workspace_id: 'ws-1', name: 'Sprint Active', goal: 'Цель', start_date: dateOnly(-3), end_date: dateOnly(4), capacity: 10, status: 'active', created_at: iso(-3) },
    { id: 'sp-planning', workspace_id: 'ws-1', name: 'Sprint Plan', goal: null, start_date: dateOnly(5), end_date: dateOnly(12), capacity: 10, status: 'planning', created_at: iso(-1) },
    { id: 'sp-completed', workspace_id: 'ws-1', name: 'Sprint Done', goal: null, start_date: dateOnly(-17), end_date: dateOnly(-10), capacity: 8, status: 'completed', created_at: iso(-17) },
    { id: 'sp-other', workspace_id: 'ws-2', name: 'Other', goal: null, start_date: dateOnly(-3), end_date: dateOnly(4), capacity: 10, status: 'active', created_at: iso(-3) },
  ];
}

function makeTasks() {
  return [
    { id: 'a1', workspace_id: 'ws-1', sprint_id: 'sp-active', column: 'done', assigned_to: 'w1', title: 'A1', full_id: 'ONIT-1', priority: 'high', cognitive_weight: 1, created_at: iso(-6), moved_to_column_at: iso(-1) },
    { id: 'a2', workspace_id: 'ws-1', sprint_id: 'sp-active', column: 'in_progress', assigned_to: 'w1', title: 'A2', full_id: 'ONIT-2', priority: 'high', cognitive_weight: 1, created_at: iso(-5), moved_to_column_at: iso(-1), deadline: iso(1) },
    { id: 'a3', workspace_id: 'ws-1', sprint_id: 'sp-active', column: 'review', assigned_to: 'w2', title: 'A3', full_id: 'ONIT-3', priority: 'medium', cognitive_weight: 0, created_at: iso(-4), moved_to_column_at: iso(-1) },
    { id: 'p0', workspace_id: 'ws-1', sprint_id: 'sp-planning', column: 'backlog', assigned_to: 'w3', title: 'P0', full_id: 'ONIT-4', priority: 'medium', cognitive_weight: 1, created_at: iso(-2), moved_to_column_at: null },
    { id: 'c1', workspace_id: 'ws-1', sprint_id: 'sp-completed', column: 'done', assigned_to: 'w1', title: 'C1', full_id: 'ONIT-5', priority: 'low', cognitive_weight: 2, created_at: iso(-20), moved_to_column_at: iso(-15) },
    { id: 'tA', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w1', title: 'Task A', full_id: 'ONIT-10', priority: 'critical', cognitive_weight: 2, created_at: iso(-10), moved_to_column_at: iso(-8), deadline: iso(-2), is_blocked: false },
    { id: 'tB', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w1', title: 'Task B', full_id: 'ONIT-11', priority: 'high', cognitive_weight: 1, created_at: iso(-2), moved_to_column_at: null, deadline: iso(2), is_blocked: false },
    { id: 'tC', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w2', title: 'Task C', full_id: 'ONIT-12', priority: 'critical', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null, deadline: null, is_blocked: true },
    { id: 'tD', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w2', title: 'Task D', full_id: 'ONIT-13', priority: 'medium', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null, deadline: iso(20), is_blocked: false },
    { id: 'tE', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: null, title: 'Task E', full_id: 'ONIT-14', priority: 'high', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null, deadline: null, is_blocked: false },
    { id: 'tF', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w3', title: 'Task F', full_id: 'ONIT-15', priority: 'low', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null, deadline: null, is_blocked: false },
    { id: 'tInbox', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w1', title: 'Inbox', full_id: 'ONIT-16', priority: 'critical', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null, is_inbox: true },
    { id: 'tSub', workspace_id: 'ws-1', sprint_id: null, column: 'backlog', assigned_to: 'w1', title: 'Sub', full_id: 'ONIT-17', priority: 'critical', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null, parent_task_id: 'tA' },
    { id: 'tOther', workspace_id: 'ws-1', sprint_id: 'sp-completed', column: 'backlog', assigned_to: 'w1', title: 'Other', full_id: 'ONIT-18', priority: 'critical', cognitive_weight: 0, created_at: iso(-1), moved_to_column_at: null },
    { id: 'tDone', workspace_id: 'ws-1', sprint_id: null, column: 'done', assigned_to: 'w1', title: 'Done', full_id: 'ONIT-19', priority: 'low', cognitive_weight: 0, created_at: iso(-9), moved_to_column_at: iso(-1) },
  ];
}

const ENRICHMENTS = [
  { task_id: 'a1', workspace_id: 'ws-1', story_points: 5 },
  { task_id: 'a2', workspace_id: 'ws-1', story_points: 3 },
  { task_id: 'a3', workspace_id: 'ws-1', story_points: 2 },
  { task_id: 'p0', workspace_id: 'ws-1', story_points: 2 },
  { task_id: 'c1', workspace_id: 'ws-1', story_points: 4 },
  { task_id: 'tA', workspace_id: 'ws-1', story_points: 3 },
  { task_id: 'tB', workspace_id: 'ws-1', story_points: 2 },
  { task_id: 'tC', workspace_id: 'ws-1', story_points: 5 },
  { task_id: 'tD', workspace_id: 'ws-1', story_points: 8 },
  { task_id: 'tF', workspace_id: 'ws-1', story_points: 1 },
  { task_id: 'tDone', workspace_id: 'ws-1', story_points: 5 },
];

const WORKERS = [
  { id: 'w1', workspace_id: 'ws-1', display_name: 'Анна', type: 'human', is_active: true },
  { id: 'w2', workspace_id: 'ws-1', display_name: 'Бот', type: 'agent', is_active: true },
  { id: 'w3', workspace_id: 'ws-1', display_name: 'Иван', type: 'human', is_active: true },
  { id: 'w4', workspace_id: 'ws-1', display_name: 'Уволен', type: 'human', is_active: false },
];

function setupSupabase(overrides: {
  settings?: Record<string, unknown>;
  sprints?: Array<Record<string, unknown>>;
  tasks?: Array<Record<string, unknown>>;
  enrichments?: Array<Record<string, unknown>>;
  workers?: Array<Record<string, unknown>>;
  orphanBlockers?: Array<Record<string, unknown>>;
  errorTable?: string;
} = {}) {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    workspace_settings: [{ workspace_id: 'ws-1', ...(overrides.settings ?? SETTINGS) }],
    sprints: overrides.sprints ?? makeSprints(),
    tasks: overrides.tasks ?? makeTasks(),
    task_enrichments: overrides.enrichments ?? ENRICHMENTS,
    workers: overrides.workers ?? WORKERS,
    orphan_blockers: overrides.orphanBlockers ?? [],
  };
  const from = vi.fn((table: string) => {
    const filters: Array<[string, unknown]> = [];
    let single = false;
    let order: { column: string; ascending: boolean } | null = null;
    let limitN: number | null = null;
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      filters.push([column, value]);
      return chain;
    });
    chain.order = vi.fn((column: string, options?: { ascending?: boolean }) => {
      order = { column, ascending: options?.ascending !== false };
      return chain;
    });
    chain.limit = vi.fn((n: number) => {
      limitN = n;
      return chain;
    });
    chain.maybeSingle = vi.fn(() => {
      single = true;
      return chain;
    });
    chain.then = (resolve: (value: unknown) => unknown) => {
      if (overrides.errorTable === table) {
        return Promise.resolve(resolve({ data: null, error: { message: 'boom' } }));
      }
      let rows = (tables[table] ?? []).filter((row) =>
        filters.every(([column, value]) => row[column] === value),
      );
      if (order) {
        const { column, ascending } = order;
        rows = rows.sort((a, b) =>
          (String(a[column] ?? '') < String(b[column] ?? '') ? -1 : 1) * (ascending ? 1 : -1),
        );
      }
      if (limitN !== null) rows = rows.slice(0, limitN);
      if (table === 'workspace_settings') rows = rows.slice(0, 1);
      if (single) return Promise.resolve(resolve({ data: rows[0] ?? null, error: null }));
      return Promise.resolve(resolve({ data: rows, error: null }));
    };
    return chain;
  });
  mocks.supabase = { from };
}

const ANALYTICS = {
  workspace_id: 'ws-1',
  generated_at: NOW.toISOString(),
  timezone: 'UTC' as const,
  data_as_of: NOW.toISOString(),
  period: {
    type: 'custom' as const,
    from: iso(-3),
    to: iso(5),
    label: 'Произвольный период (UTC)',
    sprint_id: null,
  },
  comparison_period: null,
  metrics: { sprint_progress: { value: 50, unit: 'percent' }, throughput_tasks: { value: 2, unit: 'tasks' } },
  comparison: null,
  groups: null,
  warnings: [],
  definitions: {},
};

beforeEach(() => {
  mocks.loadAnalytics.mockReset();
  mocks.loadAnalytics.mockResolvedValue(ANALYTICS);
  setupSupabase();
});

describe('get_sprints / get_active_sprint', () => {
  it('lists workspace sprints with summaries, status filter and limit', async () => {
    const res = await getSprints({ key: KEY, now: NOW });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.total).toBe(3);
    expect(res.sprints.map((sprint) => sprint.id)).toEqual(['sp-planning', 'sp-active', 'sp-completed']);
    const active = res.sprints.find((sprint) => sprint.id === 'sp-active')!;
    expect(active).toMatchObject({
      name: 'Sprint Active',
      goal: 'Цель',
      status: 'active',
      capacity: 10,
      tasks_total: 3,
      tasks_done: 1,
      tasks_open: 2,
      in_progress: 1,
      on_review: 1,
      planned_sp: 10,
      done_sp: 5,
      progress_percent: 50,
      total_days: 8,
      days_elapsed: 3,
      days_left: 5,
    });
    const filtered = await getSprints({ key: KEY, status: 'active', now: NOW });
    expect(filtered.success && filtered.sprints.map((s) => s.id)).toEqual(['sp-active']);
    const limited = await getSprints({ key: KEY, limit: 2, now: NOW });
    expect(limited.success && limited.sprints).toHaveLength(2);
    expect(limited.success && limited.total).toBe(3);
  });

  it('returns null SP fields when story points are disabled', async () => {
    setupSupabase({ settings: { story_points_config: { enabled: false, sprint_enabled: false }, flow_config: {} } });
    const res = await getSprints({ key: KEY, now: NOW });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const active = res.sprints.find((sprint) => sprint.id === 'sp-active')!;
    expect(active.planned_sp).toBeNull();
    expect(active.done_sp).toBeNull();
    expect(active.progress_percent).toBeNull();
    expect(active.tasks_total).toBe(3);
  });

  it('validates filters and returns the active sprint or null with a message', async () => {
    await expect(getSprints({ key: KEY, status: 'done' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getSprints({ key: KEY, limit: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getSprints({ key: KEY, limit: 51 })).rejects.toMatchObject({ type: 'invalid_params' });

    const active = await getActiveSprint({ key: KEY, now: NOW });
    expect(active.success).toBe(true);
    if (active.success) {
      expect(active.sprint?.id).toBe('sp-active');
      expect(active.message).toBeNull();
    }
    setupSupabase({ sprints: makeSprints().filter((sprint) => sprint.status !== 'active') });
    const none = await getActiveSprint({ key: KEY, now: NOW });
    expect(none.success).toBe(true);
    if (none.success) {
      expect(none.sprint).toBeNull();
      expect(none.message).toBe('No active sprint.');
    }
  });

  it('wraps database errors as internal_error', async () => {
    setupSupabase({ errorTable: 'sprints' });
    const error = await getSprints({ key: KEY, now: NOW }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });
  });
});

describe('get_sprint_report', () => {
  it('builds a report for a given sprint using the reporting core', async () => {
    const res = await getSprintReport({ key: KEY, sprint_id: 'sp-active', now: NOW });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.sprint).toMatchObject({ id: 'sp-active', planned_sp: 10, done_sp: 5, progress_percent: 50 });
    expect(res.period).toEqual(ANALYTICS.period);
    expect(res.metrics).toEqual(ANALYTICS.metrics);
    expect(res.warnings).toEqual([]);
    expect(mocks.loadAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        period: { type: 'custom', from: dateOnly(-3), to: dateOnly(4) },
        compare: null,
        filters: { sprint_id: 'sp-active' },
        group_by: null,
        limit: 20,
        now: NOW,
      }),
    );
    const metrics = mocks.loadAnalytics.mock.calls[0][0].metrics;
    expect(metrics).toEqual(
      expect.arrayContaining([
        'sprint_progress',
        'sprint_forecast',
        'throughput_tasks',
        'throughput_sp',
        'cycle_time',
        'lead_time',
        'rework',
        'overdue',
        'blocked',
        'wip',
        'in_review',
        'unassigned',
        'worker_load',
      ]),
    );
  });

  it('defaults to the active sprint and resolves completed sprints by id', async () => {
    const active = await getSprintReport({ key: KEY, now: NOW });
    expect(active.success).toBe(true);
    const completed = await getSprintReport({ key: KEY, sprint_id: 'sp-completed', now: NOW });
    expect(completed.success).toBe(true);
    if (completed.success) expect(completed.sprint).toMatchObject({ id: 'sp-completed' });
  });

  it('rejects missing/unknown/foreign sprints', async () => {
    await expect(getSprintReport({ key: KEY, sprint_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getSprintReport({ key: KEY, sprint_id: 'sp-other' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getSprintReport({ key: KEY, sprint_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    setupSupabase({ sprints: makeSprints().filter((sprint) => sprint.status !== 'active') });
    await expect(getSprintReport({ key: KEY, now: NOW })).rejects.toMatchObject({ type: 'invalid_params' });
  });
});

describe('suggest_sprint_scope', () => {
  it('suggests deterministic scope under remaining SP capacity and excludes blocked/over capacity', async () => {
    const res = await suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', now: NOW });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const selected = res.selected as Array<Record<string, unknown>>;
    expect(selected.map((item) => item.id)).toEqual(['tA', 'tB', 'tF']);
    expect(selected[0]).toMatchObject({
      full_id: 'ONIT-10',
      title: 'Task A',
      priority: 'critical',
      sp: 3,
      assignee_id: 'w1',
      assignee_name: 'Анна',
      blocked: false,
    });
    expect(selected[0].reasons).toEqual(
      expect.arrayContaining(['critical', 'overdue', 'stale_7d_plus', 'has_sp']),
    );
    expect(selected[1].reasons).toEqual(expect.arrayContaining(['high', 'due_soon_3d', 'has_sp']));
    const excluded = res.excluded as Array<Record<string, unknown>>;
    const reasonById = new Map(excluded.map((item) => [item.id, item.reason]));
    expect(reasonById.get('tC')).toBe('blocked');
    expect(reasonById.get('tD')).toBe('over_capacity');
    expect(reasonById.get('tE')).toBe('no_assignee');
    expect(reasonById.has('tInbox')).toBe(false);
    expect(reasonById.has('tSub')).toBe(false);
    expect(reasonById.has('tOther')).toBe(false);
    expect(res.totals).toMatchObject({
      capacity: 10,
      unit: 'sp',
      planned_sp: 2,
      selected_count: 3,
      selected_sp: 6,
    });
    expect(typeof res.formula).toBe('string');
    expect(res.warnings).toEqual([]);
  });

  it('includes blocked tasks when include_blocked=true and flags them', async () => {
    const res = await suggestSprintScope({
      key: KEY,
      sprint_id: 'sp-planning',
      include_blocked: true,
      now: NOW,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const selected = res.selected as Array<Record<string, unknown>>;
    expect(selected.map((item) => item.id)).toEqual(['tA', 'tC']);
    expect(selected[1]).toMatchObject({ id: 'tC', blocked: true, sp: 5 });
    const excluded = res.excluded as Array<Record<string, unknown>>;
    expect(excluded.map((item) => item.id)).toEqual(expect.arrayContaining(['tB', 'tD', 'tF', 'tE']));
    const overIds = excluded.filter((item) => item.reason === 'over_capacity').map((item) => item.id);
    expect(overIds).toEqual(expect.arrayContaining(['tB', 'tD', 'tF']));
    expect(excluded.find((item) => item.id === 'tE')?.reason).toBe('no_assignee');
  });

  it('supports capacity_override, candidate_limit and SP-disabled (task count) mode', async () => {
    const small = await suggestSprintScope({
      key: KEY,
      sprint_id: 'sp-planning',
      capacity_override: 4,
      now: NOW,
    });
    expect(small.success).toBe(true);
    if (small.success) {
      expect((small.selected as Array<Record<string, unknown>>).map((item) => item.id)).toEqual(['tB']);
      expect(small.totals).toMatchObject({ capacity: 4, remaining_sp: 0 });
    }

    const limited = await suggestSprintScope({
      key: KEY,
      sprint_id: 'sp-planning',
      candidate_limit: 2,
      now: NOW,
    });
    expect(limited.success).toBe(true);
    if (limited.success) {
      expect((limited.selected as Array<Record<string, unknown>>).map((item) => item.id)).toEqual(['tA']);
    }

    setupSupabase({ settings: { story_points_config: { enabled: false, sprint_enabled: false }, flow_config: {} } });
    const taskMode = await suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', now: NOW });
    expect(taskMode.success).toBe(true);
    if (taskMode.success) {
      const selected = taskMode.selected as Array<Record<string, unknown>>;
      expect(selected.map((item) => item.id)).toEqual(['tA', 'tB', 'tD', 'tF']);
      expect(selected.every((item) => item.sp === null)).toBe(true);
      expect(taskMode.totals).toMatchObject({
        capacity: 10,
        unit: 'tasks',
        planned_tasks: 1,
        selected_count: 4,
        remaining_tasks: 5,
      });
    }
  });

  it('warns when sprint capacity is zero', async () => {
    const sprints = makeSprints().map((sprint) =>
      sprint.id === 'sp-planning' ? { ...sprint, capacity: 0 } : sprint,
    );
    setupSupabase({ sprints });
    const res = await suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', now: NOW });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.selected).toEqual([]);
      expect(res.warnings).toContain('sprint_capacity_zero');
    }
  });

  it('validates arguments and sprint status/workspace', async () => {
    await expect(suggestSprintScope({ key: KEY })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(suggestSprintScope({ key: KEY, sprint_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(suggestSprintScope({ key: KEY, sprint_id: 'sp-other' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(suggestSprintScope({ key: KEY, sprint_id: 'sp-completed' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', candidate_limit: 0 }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', candidate_limit: 51 }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', include_blocked: 'yes' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      suggestSprintScope({ key: KEY, sprint_id: 'sp-planning', capacity_override: -1 }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });
});
