import { describe, it, expect } from 'vitest';
import {
  computeBoardAnalytics,
  filterAnalyticsTasks,
  type AnalyticsBaseData,
  type AnalyticsFilters,
  type AnalyticsHistoryData,
  type AnalyticsSprintRow,
  type AnalyticsTaskRow,
  type AnalyticsWorkerRow,
} from '../../src/lib/server/reporting/loadBoardAnalytics';
import type { MetricId, GroupBy } from '../../src/lib/server/reporting/catalog';
import type { ResolvedPeriod } from '../../src/lib/server/reporting/periods';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = new Date();
const NOW_MS = NOW.getTime();
const iso = (days: number, hours = 0) =>
  new Date(NOW_MS + days * DAY + hours * HOUR).toISOString();
const pad = (value: number) => String(value).padStart(2, '0');
const dateOnly = (days: number) => {
  const d = new Date(NOW_MS + days * DAY);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
};

const PERIOD: ResolvedPeriod = {
  type: 'custom',
  from: iso(-10),
  to: iso(1),
  label: 'test',
  sprint_id: null,
};
const PREVIOUS_PERIOD: ResolvedPeriod = {
  type: 'custom',
  from: iso(-22),
  to: iso(-10),
  label: 'prev',
  sprint_id: null,
};

function makeTask(overrides: Partial<AnalyticsTaskRow> & { id: string }): AnalyticsTaskRow {
  return {
    workspace_id: 'ws-1',
    full_id: null,
    task_number: null,
    title: overrides.id,
    column: 'backlog',
    priority: 'medium',
    tags: [],
    deadline: null,
    created_at: iso(-5),
    moved_to_column_at: iso(-1),
    assigned_to: null,
    reviewer_id: null,
    handoff_to: null,
    sprint_id: null,
    parent_task_id: null,
    is_inbox: false,
    is_blocked: false,
    needs_human: false,
    cognitive_weight: 0,
    ...overrides,
  };
}

const TASKS: AnalyticsTaskRow[] = [
  makeTask({ id: 't1', task_number: 1, title: 'Готово в спринте', column: 'done', assigned_to: 'w1', sprint_id: 'sp-active', priority: 'high', tags: ['ui'], moved_to_column_at: iso(-1), created_at: iso(-6) }),
  makeTask({ id: 't2', task_number: 2, title: 'В работе просрочена', column: 'in_progress', assigned_to: 'w1', sprint_id: 'sp-active', priority: 'critical', tags: ['ui', 'bug'], deadline: iso(-2), moved_to_column_at: iso(-6), created_at: iso(-8), cognitive_weight: 2 }),
  makeTask({ id: 't3', task_number: 3, title: 'На проверке', column: 'review', assigned_to: 'w2', sprint_id: 'sp-active', priority: 'medium', tags: ['bug'], deadline: iso(3), moved_to_column_at: iso(-2), created_at: iso(-4) }),
  makeTask({ id: 't4', task_number: 4, title: 'Бэклог без исполнителя', column: 'backlog', priority: 'low', deadline: iso(-1), moved_to_column_at: iso(-4), created_at: iso(-5) }),
  makeTask({ id: 't5', task_number: 5, title: 'Блокер', column: 'backlog', assigned_to: 'w3', priority: 'high', tags: ['ui'], deadline: iso(5), moved_to_column_at: iso(-1), created_at: iso(-2), is_blocked: true }),
  makeTask({ id: 't6', task_number: 6, title: 'Inbox', column: 'in_progress', is_inbox: true, moved_to_column_at: iso(-1) }),
  makeTask({ id: 't7', task_number: 7, title: 'Подзадача', column: 'backlog', parent_task_id: 't4', moved_to_column_at: iso(-1) }),
  makeTask({ id: 't8', task_number: 8, title: 'В работе без исполнителя', column: 'in_progress', moved_to_column_at: iso(-2), created_at: iso(-3) }),
  makeTask({ id: 't9', task_number: 9, title: 'В работе у агента', column: 'in_progress', assigned_to: 'w2', sprint_id: 'sp-active', tags: ['infra'], moved_to_column_at: iso(-1), created_at: iso(-3) }),
  makeTask({ id: 't10', task_number: 10, title: 'Старое завершение', column: 'done', assigned_to: 'w1', priority: 'low', tags: ['ui'], moved_to_column_at: iso(-2), created_at: iso(-12) }),
  makeTask({ id: 't11', task_number: 11, title: 'Прошлый период', column: 'done', assigned_to: 'w3', moved_to_column_at: iso(-15), created_at: iso(-18) }),
];

const SETTINGS = {
  story_points_config: { enabled: true, sprint_enabled: true, values: [1, 2, 3, 5, 8], hours_per_sp: {} },
  enable_cognitive_budget: true,
  velocity_window_days: 14,
  flow_config: {},
};

const SPRINTS: AnalyticsSprintRow[] = [
  { id: 'sp-active', workspace_id: 'ws-1', name: 'Sprint A', status: 'active', start_date: dateOnly(-10), end_date: dateOnly(3), capacity: 20, goal: 'Цель', created_at: iso(-10) },
  { id: 'sp-prev', workspace_id: 'ws-1', name: 'Sprint 0', status: 'completed', start_date: dateOnly(-24), end_date: dateOnly(-11), capacity: 10, goal: null, created_at: iso(-24) },
];

const WORKERS: AnalyticsWorkerRow[] = [
  { id: 'w1', workspace_id: 'ws-1', type: 'human', display_name: 'Анна', role: 'admin', role_title: 'PM', source_id: 'p1', is_active: true },
  { id: 'w2', workspace_id: 'ws-1', type: 'agent', display_name: 'Бот', role: null, role_title: null, source_id: 'agent::Bot', is_active: true },
  { id: 'w3', workspace_id: 'ws-1', type: 'human', display_name: 'Иван', role: 'member', role_title: null, source_id: 'p3', is_active: true },
  { id: 'w4', workspace_id: 'ws-1', type: 'human', display_name: 'Уволен', role: 'member', role_title: null, source_id: 'p4', is_active: false },
];

const ENRICHMENTS = [
  { task_id: 't1', story_points: 5 },
  { task_id: 't2', story_points: 3 },
  { task_id: 't3', story_points: 2 },
  { task_id: 't5', story_points: 8 },
  { task_id: 't9', story_points: 1 },
  { task_id: 't10', story_points: 2 },
  { task_id: 't11', story_points: 4 },
];

const HISTORY: AnalyticsHistoryData = {
  currentCompleted: [
    { task_id: 't1', from_column: 'in_progress', to_column: 'done', moved_at: iso(-1) },
    { task_id: 't10', from_column: 'in_progress', to_column: 'done', moved_at: iso(-2) },
  ],
  previousCompleted: [
    { task_id: 't11', from_column: 'in_progress', to_column: 'done', moved_at: iso(-15) },
  ],
  timelines: [
    { task_id: 't1', from_column: 'backlog', to_column: 'in_progress', moved_at: iso(-5) },
    { task_id: 't1', from_column: 'in_progress', to_column: 'done', moved_at: iso(-1) },
    { task_id: 't10', from_column: 'backlog', to_column: 'in_progress', moved_at: iso(-4) },
    { task_id: 't10', from_column: 'in_progress', to_column: 'done', moved_at: iso(-2) },
    { task_id: 't11', from_column: 'backlog', to_column: 'in_progress', moved_at: iso(-16) },
    { task_id: 't11', from_column: 'in_progress', to_column: 'done', moved_at: iso(-15) },
  ],
  reworkRows: [
    { task_id: 't2', from_column: 'review', to_column: 'in_progress', moved_at: iso(-2), worker_id: 'w1' },
    { task_id: 't11', from_column: 'review', to_column: 'in_progress', moved_at: iso(-17), worker_id: 'w3' },
  ],
};

const ORPHAN_BLOCKERS = [
  {
    id: 't9',
    title: 'В работе у агента',
    column: 'in_progress',
    assigned_to: 'w2',
    assignee_name: 'Бот',
    hours_blocked: 12,
    workspace_id: 'ws-1',
  },
];

function run(options: {
  metrics: MetricId[];
  filters?: AnalyticsFilters;
  group_by?: GroupBy | null;
  limit?: number;
  base?: Partial<AnalyticsBaseData>;
  history?: Partial<AnalyticsHistoryData>;
  period?: ResolvedPeriod;
  comparisonPeriod?: ResolvedPeriod | null;
  compareRequested?: 'previous_period' | 'previous_sprint' | null;
}) {
  const base: AnalyticsBaseData = {
    workspace: { task_prefix: 'ONIT' },
    settings: SETTINGS,
    tasks: TASKS,
    enrichments: ENRICHMENTS,
    sprints: SPRINTS,
    workers: WORKERS,
    reviewBacklogRows: [],
    stuckTaskRows: [],
    orphanBlockerRows: ORPHAN_BLOCKERS as AnalyticsBaseData['orphanBlockerRows'],
    pendingEscalationRows: [],
    ...(options.base ?? {}),
  };
  const history: AnalyticsHistoryData = { ...HISTORY, ...(options.history ?? {}) };
  return computeBoardAnalytics(base, history, {
    workspaceId: 'ws-1',
    metrics: options.metrics,
    period: options.period ?? PERIOD,
    comparisonPeriod: options.comparisonPeriod ?? null,
    compareRequested: options.compareRequested ?? null,
    filters: options.filters,
    groupBy: options.group_by ?? null,
    limit: options.limit ?? 20,
    now: NOW,
  });
}

describe('reporting analytics: filters', () => {
  it('excludes inbox and subtasks by default and honors include flags', () => {
    const defaults = filterAnalyticsTasks(TASKS);
    expect(defaults.map((t) => t.id)).not.toContain('t6');
    expect(defaults.map((t) => t.id)).not.toContain('t7');
    expect(filterAnalyticsTasks(TASKS, { include_inbox: true }).map((t) => t.id)).toContain('t6');
    expect(filterAnalyticsTasks(TASKS, { include_subtasks: true }).map((t) => t.id)).toContain('t7');
  });

  it('filters by assignee, reviewer, tags (case-insensitive), priorities, sprint', () => {
    expect(filterAnalyticsTasks(TASKS, { assignee_ids: ['w1'] }).map((t) => t.id)).toEqual(['t1', 't2', 't10']);
    expect(filterAnalyticsTasks(TASKS, { tags: ['BUG'] }).map((t) => t.id)).toEqual(['t2', 't3']);
    expect(filterAnalyticsTasks(TASKS, { priorities: ['critical'] }).map((t) => t.id)).toEqual(['t2']);
    expect(filterAnalyticsTasks(TASKS, { sprint_id: 'sp-active' }).map((t) => t.id)).toEqual(['t1', 't2', 't3', 't9']);
    expect(filterAnalyticsTasks(TASKS, { reviewer_ids: ['w1'] })).toEqual([]);
  });
});

describe('reporting analytics: state metrics', () => {
  it('computes board state metrics with details and definitions', () => {
    const res = run({
      metrics: ['wip', 'in_review', 'backlog', 'overdue', 'blocked', 'unassigned', 'stale', 'wip_aging', 'backlog_health'],
    });
    expect(res.workspace_id).toBe('ws-1');
    expect(res.timezone).toBe('UTC');
    expect(res.data_as_of).toBe(NOW.toISOString());
    expect(res.metrics.wip).toMatchObject({ value: 3, unit: 'tasks' });
    expect(res.metrics.in_review.value).toBe(1);
    expect(res.metrics.backlog.value).toBe(2);
    expect(res.metrics.overdue.value).toBe(2);
    expect(res.metrics.blocked.value).toBe(2);
    expect(res.metrics.unassigned.value).toBe(2);
    expect(res.metrics.stale.value).toBe(2);
    expect(res.metrics.wip_aging.value).toBe(1);
    expect(res.metrics.backlog_health.value).toBe(2);
    expect(res.metrics.backlog_health.details).toMatchObject({
      unassigned: 1,
      unestimated: 1,
      stale: 1,
      overdue: 1,
      blocked: 1,
    });
    const overdueItems = res.metrics.overdue.details?.items as Array<Record<string, unknown>>;
    expect(overdueItems.map((item) => item.id)).toEqual(['t2', 't4']);
    expect(overdueItems[0]).toMatchObject({
      full_id: 'ONIT-2',
      days_overdue: 2,
      assignee: 'Анна',
    });
    const blockedItems = res.metrics.blocked.details?.items as Array<Record<string, unknown>>;
    expect(blockedItems.map((item) => [item.id, item.reason])).toEqual([
      ['t5', 'is_blocked'],
      ['t9', 'orphan_blocker'],
    ]);
    expect(res.definitions.wip).toContain('in_progress');
    expect(res.groups).toBeNull();
  });

  it('applies filters to state metrics', () => {
    expect(run({ metrics: ['wip', 'in_review', 'backlog'], filters: { assignee_ids: ['w1'] } }).metrics).toMatchObject({
      wip: { value: 1 },
      in_review: { value: 0 },
      backlog: { value: 0 },
    });
    const sprint = run({ metrics: ['wip', 'in_review', 'backlog'], filters: { sprint_id: 'sp-active' } });
    expect(sprint.metrics.wip.value).toBe(2);
    expect(sprint.metrics.in_review.value).toBe(1);
    expect(sprint.metrics.backlog.value).toBe(0);
    expect(run({ metrics: ['wip'], filters: { include_inbox: true } }).metrics.wip.value).toBe(4);
    expect(run({ metrics: ['backlog'], filters: { include_subtasks: true } }).metrics.backlog.value).toBe(3);
    expect(run({ metrics: ['wip'], filters: { tags: ['bug'] } }).metrics.wip.value).toBe(1);
    expect(run({ metrics: ['wip'], filters: { priorities: ['critical'] } }).metrics.wip.value).toBe(1);
  });
});

describe('reporting analytics: period metrics and comparison', () => {
  it('computes throughput, cycle/lead time and rework for the period', () => {
    const res = run({ metrics: ['throughput_tasks', 'throughput_sp', 'cycle_time', 'lead_time', 'rework'] });
    expect(res.metrics.throughput_tasks).toMatchObject({ value: 2, unit: 'tasks' });
    expect(res.metrics.throughput_sp).toMatchObject({ value: 7, unit: 'sp' });
    expect(res.metrics.cycle_time.value).toBe(72);
    expect(res.metrics.cycle_time.details).toMatchObject({
      avg_hours: 72,
      median_hours: 72,
      tasks_with_cycle: 2,
      tasks_completed: 2,
    });
    expect(res.metrics.lead_time.value).toBe(180);
    expect(res.metrics.lead_time.details).toMatchObject({
      avg_hours: 180,
      median_hours: 180,
      tasks_with_value: 2,
      tasks_completed: 2,
    });
    expect(res.metrics.rework.value).toBe(0.5);
    expect(res.metrics.rework.details).toMatchObject({ rework_count: 1, completed_tasks: 2 });
    expect(res.warnings).not.toContain('no_completed_tasks_in_period');
  });

  it('compares period metrics with the previous period', () => {
    const res = run({
      metrics: ['throughput_tasks', 'throughput_sp', 'cycle_time', 'lead_time', 'rework'],
      comparisonPeriod: PREVIOUS_PERIOD,
      compareRequested: 'previous_period',
    });
    expect(res.comparison).not.toBeNull();
    expect(res.comparison?.period).toEqual(PREVIOUS_PERIOD);
    expect(res.comparison?.metrics).toEqual({
      throughput_tasks: 1,
      throughput_sp: 4,
      cycle_time: 24,
      lead_time: 72,
      rework: 1,
    });
  });

  it('warns when comparison cannot be resolved or period has no completions', () => {
    const noComparison = run({
      metrics: ['throughput_tasks'],
      compareRequested: 'previous_period',
      comparisonPeriod: null,
    });
    expect(noComparison.comparison).toBeNull();
    expect(noComparison.warnings).toContain('comparison_unavailable');

    const emptyHistory = run({
      metrics: ['throughput_tasks', 'cycle_time', 'rework'],
      history: { currentCompleted: [] },
    });
    expect(emptyHistory.metrics.throughput_tasks.value).toBe(0);
    expect(emptyHistory.metrics.cycle_time.value).toBeNull();
    expect(emptyHistory.warnings).toContain('no_completed_tasks_in_period');

    const noTimeline = run({
      metrics: ['cycle_time', 'lead_time'],
      history: { timelines: [] },
    });
    expect(noTimeline.metrics.cycle_time.value).toBeNull();
    expect(noTimeline.metrics.lead_time.value).toBe(180);
    expect(noTimeline.warnings).toContain('cycle_time_unavailable');
    expect(noTimeline.warnings).not.toContain('lead_time_unavailable');
  });
});

describe('reporting analytics: sprint and workload', () => {
  it('computes sprint progress and forecast from the active sprint', () => {
    const res = run({ metrics: ['sprint_progress', 'sprint_forecast'] });
    expect(res.metrics.sprint_progress.value).toBe(45.5);
    expect(res.metrics.sprint_progress.details).toMatchObject({
      sprint_id: 'sp-active',
      planned_sp: 11,
      done_sp: 5,
      remaining_sp: 6,
      capacity: 20,
      done_tasks: 1,
      total_tasks: 4,
      in_progress: 2,
      on_review: 1,
      days_left: 4,
    });
    expect(res.metrics.sprint_forecast.value).toBe(2);
    expect(res.metrics.sprint_forecast.details).toMatchObject({
      sprint_id: 'sp-active',
      days_left: 4,
      sp_per_day_total: 0.5,
      forecast_sp: 2,
    });
  });

  it('computes worker load for active workers only and respects assignee filter', () => {
    const res = run({ metrics: ['worker_load'] });
    const rows = res.metrics.worker_load.details?.rows as Array<Record<string, unknown>>;
    expect(res.metrics.worker_load.value).toBe(3);
    expect(rows.map((row) => row.worker_id)).toEqual(['w1', 'w2', 'w3']);
    expect(rows[0]).toMatchObject({
      worker_id: 'w1',
      display_name: 'Анна',
      type: 'human',
      active_tasks: 1,
      cognitive_load: 2,
      assigned_sp: 3,
      forecast_sp: 2,
      gap: 1,
    });
    expect(rows[1]).toMatchObject({
      worker_id: 'w2',
      type: 'agent',
      active_tasks: 2,
      assigned_sp: 3,
      forecast_sp: 0,
      gap: 3,
    });
    expect(rows[2]).toMatchObject({ worker_id: 'w3', active_tasks: 1, assigned_sp: 0, gap: 0 });
    expect(rows.some((row) => row.worker_id === 'w4')).toBe(false);

    const filtered = run({ metrics: ['worker_load'], filters: { assignee_ids: ['w2'] } });
    const filteredRows = filtered.metrics.worker_load.details?.rows as Array<Record<string, unknown>>;
    expect(filteredRows.map((row) => row.worker_id)).toEqual(['w2']);
  });

  it('returns null SP fields and warning when story points are disabled', () => {
    const res = run({
      metrics: ['throughput_sp', 'cycle_time', 'sprint_progress', 'sprint_forecast', 'worker_load'],
      base: {
        settings: {
          ...SETTINGS,
          story_points_config: { enabled: false, sprint_enabled: false, values: [1, 2, 3, 5, 8], hours_per_sp: {} },
        },
      },
    });
    expect(res.metrics.throughput_sp.value).toBeNull();
    expect(res.metrics.sprint_progress.value).toBeNull();
    expect(res.metrics.sprint_progress.details?.planned_sp).toBeNull();
    expect(res.metrics.sprint_forecast.value).toBeNull();
    expect(res.metrics.cycle_time.value).toBe(72);
    const rows = res.metrics.worker_load.details?.rows as Array<Record<string, unknown>>;
    expect(rows[0].assigned_sp).toBeNull();
    expect(rows[0].forecast_sp).toBeNull();
    expect(rows[0].gap).toBeNull();
    expect(res.warnings).toContain('story_points_disabled');
  });

  it('warns when there is no active or planning sprint', () => {
    const res = run({
      metrics: ['sprint_progress', 'sprint_forecast'],
      base: { sprints: [SPRINTS[1]] },
    });
    expect(res.metrics.sprint_progress.value).toBeNull();
    expect(res.metrics.sprint_forecast.value).toBeNull();
    expect(res.warnings).toContain('no_active_sprint');
  });
});

describe('reporting analytics: distribution and groups', () => {
  it('returns distribution rows with limit and truncation', () => {
    const res = run({ metrics: ['distribution'], group_by: 'column', limit: 2 });
    expect(res.metrics.distribution.value).toBe(2);
    const details = res.metrics.distribution.details as {
      by: string;
      truncated: boolean;
      rows: Array<Record<string, unknown>>;
    };
    expect(details.by).toBe('column');
    expect(details.truncated).toBe(true);
    expect(details.rows.map((row) => [row.key, row.total])).toEqual([
      ['done', 3],
      ['in_progress', 3],
    ]);
    expect(res.groups).not.toBeNull();
    expect(res.groups?.by).toBe('column');
    expect(res.groups?.truncated).toBe(true);
    expect(res.warnings).not.toContain('tag_tasks_counted_per_tag');
  });

  it('computes group_by breakdowns for assignee and tag without requiring distribution metric', () => {
    const res = run({ metrics: ['wip'], group_by: 'assignee' });
    expect(res.metrics.wip.value).toBe(3);
    const rows = (res.groups?.rows ?? []) as Array<Record<string, unknown>>;
    const byKey = new Map(rows.map((row) => [String(row.key), row]));
    expect(byKey.get('w1')).toMatchObject({ total: 3, wip: 1, done: 2 });
    expect(byKey.get('unassigned')).toMatchObject({ label: 'Без исполнителя', total: 2, wip: 1, backlog: 1 });
    expect(byKey.get('w2')).toMatchObject({ total: 2, wip: 1, in_review: 1 });

    const tags = run({ metrics: ['distribution'], group_by: 'tag', limit: 10 });
    expect(tags.metrics.distribution.value).toBe(4);
    expect(tags.warnings).toContain('tag_tasks_counted_per_tag');
  });

  it('defaults distribution group_by to column', () => {
    const res = run({ metrics: ['distribution'] });
    expect(res.groups?.by).toBe('column');
    expect(res.metrics.distribution.details?.by).toBe('column');
  });
});

describe('reporting analytics: warnings on empty/filtered board', () => {
  it('warns on empty board and on filters that exclude everything', () => {
    const empty = run({
      metrics: ['wip', 'blocked'],
      base: { tasks: [], enrichments: [], orphanBlockerRows: [] },
    });
    expect(empty.metrics.wip.value).toBe(0);
    expect(empty.warnings).toContain('empty_board');

    const filtered = run({ metrics: ['wip'], filters: { assignee_ids: ['nobody'] } });
    expect(filtered.metrics.wip.value).toBe(0);
    expect(filtered.warnings).toContain('no_tasks_match_filters');
  });

  it('passes through loader warnings', () => {
    const base: AnalyticsBaseData = {
      workspace: { task_prefix: 'ONIT' },
      settings: SETTINGS,
      tasks: TASKS,
      enrichments: ENRICHMENTS,
      sprints: SPRINTS,
      workers: WORKERS,
      reviewBacklogRows: [],
      stuckTaskRows: [],
      orphanBlockerRows: ORPHAN_BLOCKERS as AnalyticsBaseData['orphanBlockerRows'],
      pendingEscalationRows: [],
    };
    const res = computeBoardAnalytics(base, HISTORY, {
      workspaceId: 'ws-1',
      metrics: ['wip'],
      period: PERIOD,
      comparisonPeriod: null,
      compareRequested: null,
      now: NOW,
      warnings: ['history_truncated'],
    });
    expect(res.warnings).toContain('history_truncated');
  });
});
