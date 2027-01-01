// src/lib/server/reporting/loadBoardAnalytics.ts
// Аналитический слой досок: загрузка данных workspace и расчёт метрик каталога.
// Все периоды — UTC, полуинтервал [from, to). По умолчанию исключаются inbox
// и подзадачи; фильтры и лимиты валидируются доменным тулом.
//
// Цифры не дублируют формулы UI: текущее состояние и нагрузка считаются через
// buildFlowMetrics/buildWorkerMetrics, спринт — через getSprintTaskStats-совместимые
// выборки, дни — через computeSprintDays, выбор спринта — через pickPrimarySprint.

import { getSupabaseClient } from '../../../../lib/shared/mcpAuth';
import { invalidParams, internalError } from '../../../../lib/shared/errors';
import { normalizeStoryPointsConfig } from '../../storyPoints';
import { computeSprintDays } from '../../sprintDays';
import { pickPrimarySprint } from '../../sprintSelection';
import { buildWorkerMetrics } from '../../workerMetrics';
import {
  buildFlowMetrics,
  type FlowMetricsTask,
  type FlowMetricsWorker,
  type OrphanBlockerRow,
  type PendingEscalationRow,
  type ReviewBacklogRow,
  type StuckTaskRow,
} from '../flowMetrics';
import type { SprintInfo, TaskEntity } from '../../../types/flowboard';
import {
  GROUP_BY_OPTIONS,
  METRIC_CATALOG,
  PERIOD_METRIC_IDS,
  type GroupBy,
  type MetricId,
  type MetricUnit,
  isGroupBy,
  validateMetricList,
} from './catalog';
import {
  DEFAULT_PERIOD_TYPE,
  parsePeriodInput,
  resolveComparisonPeriod,
  resolvePeriod,
  type AnalyticsCompareInput,
  type PeriodInput,
  type ResolvedPeriod,
  type SprintPeriodRow,
} from './periods';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const STALE_DAYS = 3;
const WIP_AGING_DAYS = 5;
const DEFAULT_LIMIT = 20;
// Внутренний предел аналитики: tool query_board_analytics ограничивает его 50,
// а create_report может запросить до 500 строк таблицы (лимит xlsx/pdf).
const MAX_LIMIT = 500;
const MAX_HISTORY_ROWS = 20_000;
const HISTORY_CHUNK = 150;
const HISTORY_PAGE = 1000;

export type AnalyticsCompare = AnalyticsCompareInput;

export interface AnalyticsFilters {
  assignee_ids?: string[];
  reviewer_ids?: string[];
  tags?: string[];
  priorities?: string[];
  sprint_id?: string;
  include_inbox?: boolean;
  include_subtasks?: boolean;
}

export interface AnalyticsSettings {
  story_points_config?: unknown;
  flow_config?: Record<string, unknown> | null;
  enable_cognitive_budget?: boolean | null;
  velocity_window_days?: number | null;
}

export interface AnalyticsTaskRow {
  id: string;
  workspace_id: string;
  full_id?: string | null;
  task_number?: number | null;
  title: string;
  column: string;
  priority?: string | null;
  tags?: string[] | null;
  deadline?: string | null;
  created_at?: string | null;
  moved_to_column_at?: string | null;
  assigned_to?: string | null;
  reviewer_id?: string | null;
  handoff_to?: string | null;
  sprint_id?: string | null;
  parent_task_id?: string | null;
  is_inbox?: boolean | null;
  is_blocked?: boolean | null;
  needs_human?: boolean | null;
  cognitive_weight?: number | null;
}

export interface AnalyticsWorkerRow {
  id: string;
  workspace_id?: string | null;
  type?: string | null;
  display_name?: string | null;
  role?: string | null;
  role_title?: string | null;
  source_id?: string | null;
  is_active?: boolean | null;
}

export interface AnalyticsSprintRow extends SprintPeriodRow {
  workspace_id?: string | null;
  goal?: string | null;
  capacity?: number | null;
}

export interface AnalyticsHistoryRow {
  id?: string;
  task_id: string;
  from_column: string | null;
  to_column: string | null;
  moved_at: string;
}

export interface AnalyticsReworkRow extends AnalyticsHistoryRow {
  worker_id: string;
}

export interface AnalyticsBaseData {
  workspace: { task_prefix?: string | null } | null;
  settings: AnalyticsSettings | null;
  tasks: AnalyticsTaskRow[];
  enrichments: Array<{ task_id: string; story_points: number | null }>;
  sprints: AnalyticsSprintRow[];
  workers: AnalyticsWorkerRow[];
  reviewBacklogRows: ReviewBacklogRow[];
  stuckTaskRows: StuckTaskRow[];
  orphanBlockerRows: OrphanBlockerRow[];
  pendingEscalationRows: PendingEscalationRow[];
}

export interface AnalyticsHistoryData {
  currentCompleted: AnalyticsHistoryRow[];
  previousCompleted: AnalyticsHistoryRow[];
  timelines: AnalyticsHistoryRow[];
  reworkRows: AnalyticsReworkRow[];
}

export interface MetricResult {
  value: number | null;
  unit: MetricUnit;
  details?: Record<string, unknown>;
}

export interface AnalyticsComparison {
  period: ResolvedPeriod;
  metrics: Record<string, number | null>;
}

export interface BoardAnalyticsResult {
  workspace_id: string;
  generated_at: string;
  timezone: 'UTC';
  data_as_of: string;
  period: ResolvedPeriod;
  comparison_period: ResolvedPeriod | null;
  metrics: Record<string, MetricResult>;
  comparison: AnalyticsComparison | null;
  groups: { by: GroupBy; rows: Array<Record<string, unknown>>; truncated: boolean } | null;
  warnings: string[];
  definitions: Record<string, string>;
}

export interface ComputeAnalyticsParams {
  workspaceId: string;
  metrics: MetricId[];
  period: ResolvedPeriod;
  comparisonPeriod: ResolvedPeriod | null;
  compareRequested: AnalyticsCompare | null;
  filters?: AnalyticsFilters;
  groupBy?: GroupBy | null;
  limit?: number;
  now: Date;
  warnings?: string[];
}

export interface BoardAnalyticsRequest {
  workspaceId: string;
  metrics: MetricId[];
  period?: PeriodInput;
  compare?: AnalyticsCompare | null;
  filters?: AnalyticsFilters;
  group_by?: GroupBy | null;
  limit?: number;
  now?: Date;
  supabase?: unknown;
}

function round1(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function avgOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function medianOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function filterAnalyticsTasks(
  tasks: AnalyticsTaskRow[],
  filters?: AnalyticsFilters,
): AnalyticsTaskRow[] {
  const f = filters ?? {};
  const assignees = f.assignee_ids?.length ? new Set(f.assignee_ids) : null;
  const reviewers = f.reviewer_ids?.length ? new Set(f.reviewer_ids) : null;
  const priorities = f.priorities?.length ? new Set(f.priorities) : null;
  const tags = f.tags?.length ? new Set(f.tags.map((tag) => tag.toLowerCase())) : null;
  return tasks.filter((task) => {
    if (!f.include_inbox && task.is_inbox === true) return false;
    if (!f.include_subtasks && task.parent_task_id) return false;
    if (assignees && !(task.assigned_to && assignees.has(task.assigned_to))) return false;
    if (reviewers && !(task.reviewer_id && reviewers.has(task.reviewer_id))) return false;
    if (priorities && !(task.priority && priorities.has(task.priority))) return false;
    if (f.sprint_id && task.sprint_id !== f.sprint_id) return false;
    if (tags) {
      const taskTags = Array.isArray(task.tags) ? task.tags : [];
      const matched = taskTags.some((tag) => tags.has(String(tag).toLowerCase()));
      if (!matched) return false;
    }
    return true;
  });
}

function buildSprintInfo(
  sprint: AnalyticsSprintRow,
  tasks: AnalyticsTaskRow[],
  spOf: (taskId: string) => number,
  spEnabled: boolean,
  now: Date,
): {
  info: SprintInfo;
  plannedSp: number;
  doneSp: number;
  doneTasks: number;
  totalTasks: number;
  inProgress: number;
  onReview: number;
  daysElapsed: number;
  totalDays: number;
  daysLeft: number;
} {
  const days = computeSprintDays(sprint.start_date, sprint.end_date, now);
  const sprintTasks = tasks.filter((task) => task.sprint_id === sprint.id);
  const doneTasks = sprintTasks.filter((task) => task.column === 'done');
  const plannedSp = spEnabled
    ? round2(sprintTasks.reduce((sum, task) => sum + spOf(task.id), 0))
    : 0;
  const doneSp = spEnabled
    ? round2(doneTasks.reduce((sum, task) => sum + spOf(task.id), 0))
    : 0;
  const inProgress = sprintTasks.filter((task) => task.column === 'in_progress').length;
  const onReview = sprintTasks.filter((task) => task.column === 'review').length;
  const daysLeft = Math.max(0, days.totalDays - days.daysElapsed);
  const progress = plannedSp > 0 ? Math.round((doneSp / plannedSp) * 100) : 0;
  const info: SprintInfo = {
    id: sprint.id,
    name: sprint.name ?? '',
    topic: sprint.goal ?? '',
    startDate: sprint.start_date ?? '',
    endDate: sprint.end_date ?? '',
    daysElapsed: days.daysElapsed,
    totalDays: days.totalDays,
    progress,
    doneSP: doneSp,
    totalSP: plannedSp > 0 ? plannedSp : (sprint.capacity ?? 0),
    inProgress,
    onReview,
    isActive: sprint.status === 'active',
    taskIds: sprintTasks.map((task) => task.id),
    doneTasks: doneTasks.length,
  };
  return {
    info,
    plannedSp,
    doneSp,
    doneTasks: doneTasks.length,
    totalTasks: sprintTasks.length,
    inProgress,
    onReview,
    daysElapsed: days.daysElapsed,
    totalDays: days.totalDays,
    daysLeft,
  };
}

interface GroupRow {
  key: string;
  label: string;
  total: number;
  done: number;
  wip: number;
  in_review: number;
  backlog: number;
  overdue: number;
  blocked: number;
  unassigned: number;
  stale: number;
  [key: string]: unknown;
}

function buildGroups(
  tasks: AnalyticsTaskRow[],
  by: GroupBy,
  limit: number,
  nameOf: (id: string | null | undefined) => string | null,
  sprintNameById: Map<string, string>,
  orphanIds: Set<string>,
  nowMs: number,
): { by: GroupBy; rows: Array<Record<string, unknown>>; truncated: boolean } {
  const groups = new Map<string, GroupRow>();
  const ensure = (key: string, label: string): GroupRow => {
    const existing = groups.get(key);
    if (existing) return existing;
    const created: GroupRow = {
      key,
      label,
      total: 0,
      done: 0,
      wip: 0,
      in_review: 0,
      backlog: 0,
      overdue: 0,
      blocked: 0,
      unassigned: 0,
      stale: 0,
    };
    groups.set(key, created);
    return created;
  };
  const keysFor = (task: AnalyticsTaskRow): Array<{ key: string; label: string }> => {
    if (by === 'assignee') {
      if (!task.assigned_to) return [{ key: 'unassigned', label: 'Без исполнителя' }];
      return [{ key: task.assigned_to, label: nameOf(task.assigned_to) ?? task.assigned_to.slice(0, 8) }];
    }
    if (by === 'column') return [{ key: task.column, label: task.column }];
    if (by === 'priority') {
      return task.priority
        ? [{ key: task.priority, label: task.priority }]
        : [{ key: 'none', label: 'Без приоритета' }];
    }
    if (by === 'sprint') {
      if (!task.sprint_id) return [{ key: 'none', label: 'Без спринта' }];
      return [{ key: task.sprint_id, label: sprintNameById.get(task.sprint_id) ?? task.sprint_id.slice(0, 8) }];
    }
    const tags = Array.isArray(task.tags)
      ? task.tags.map((tag) => String(tag).trim()).filter(Boolean)
      : [];
    if (tags.length === 0) return [{ key: 'no_tags', label: 'Без тегов' }];
    const seen = new Set<string>();
    const out: Array<{ key: string; label: string }> = [];
    for (const tag of tags) {
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, label: tag });
    }
    return out;
  };

  for (const task of tasks) {
    const deadlineMs = parseMs(task.deadline);
    const movedMs = parseMs(task.moved_to_column_at);
    const isOverdue = task.column !== 'done' && deadlineMs !== null && deadlineMs < nowMs;
    const isBlocked = task.is_blocked === true || orphanIds.has(task.id);
    const isUnassigned = task.column !== 'done' && !task.assigned_to;
    const isStale = task.column !== 'done' && movedMs !== null && nowMs - movedMs > STALE_DAYS * DAY_MS;
    for (const { key, label } of keysFor(task)) {
      const row = ensure(key, label);
      row.total += 1;
      if (task.column === 'done') row.done += 1;
      if (task.column === 'in_progress') row.wip += 1;
      if (task.column === 'review') row.in_review += 1;
      if (task.column === 'backlog') row.backlog += 1;
      if (isOverdue) row.overdue += 1;
      if (isBlocked) row.blocked += 1;
      if (isUnassigned) row.unassigned += 1;
      if (isStale) row.stale += 1;
    }
  }

  const all = [...groups.values()].sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    return a.key.localeCompare(b.key);
  });
  const truncated = all.length > limit;
  const rows = all.slice(0, limit).map((row) => ({ ...row }));
  return { by, rows, truncated };
}

export function computeBoardAnalytics(
  base: AnalyticsBaseData,
  history: AnalyticsHistoryData,
  params: ComputeAnalyticsParams,
): BoardAnalyticsResult {
  const now = params.now;
  const nowMs = now.getTime();
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(params.limit || DEFAULT_LIMIT)));
  const itemLimit = limit;
  const warnings = new Set<string>(params.warnings ?? []);
  const settings = base.settings ?? {};
  const spConfig = normalizeStoryPointsConfig(settings.story_points_config);
  const spEnabled = spConfig.enabled;
  const sprintEnabled = spConfig.sprintEnabled;

  const enrichmentByTask = new Map<string, number>();
  for (const row of base.enrichments ?? []) {
    const parsed = Number(row.story_points ?? 0);
    enrichmentByTask.set(row.task_id, Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
  }
  const spOf = (taskId: string): number => enrichmentByTask.get(taskId) ?? 0;

  const allTasks = base.tasks ?? [];
  const baseTasks = filterAnalyticsTasks(allTasks, params.filters);
  const baseIds = new Set(baseTasks.map((task) => task.id));
  const taskById = new Map(baseTasks.map((task) => [task.id, task]));
  const workersAll = base.workers ?? [];
  const workersActive = workersAll.filter((worker) => worker.is_active !== false);
  const workerNames = new Map<string, string>();
  for (const worker of workersAll) {
    workerNames.set(worker.id, worker.display_name || worker.id.slice(0, 8));
  }
  const nameOf = (id: string | null | undefined): string | null => {
    if (!id) return null;
    return workerNames.get(id) ?? id.slice(0, 8);
  };
  const prefix = base.workspace?.task_prefix ?? null;
  const fullIdOf = (task: AnalyticsTaskRow): string | null =>
    task.full_id || (prefix && task.task_number != null ? prefix + '-' + task.task_number : null);
  const item = (
    task: AnalyticsTaskRow,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: task.id,
    full_id: fullIdOf(task),
    title: task.title,
    column: task.column,
    priority: task.priority ?? null,
    assignee: nameOf(task.assigned_to),
    deadline: task.deadline ?? null,
    ...extra,
  });
  const mk = (
    id: MetricId,
    value: number | null,
    details?: Record<string, unknown>,
  ): MetricResult => ({
    value: value === null || Number.isFinite(value) ? value : null,
    unit: METRIC_CATALOG[id].unit,
    ...(details ? { details } : {}),
  });

  const sprints = base.sprints ?? [];
  const sprintNameById = new Map<string, string>();
  for (const sprint of sprints) {
    const name = sprint.name && sprint.name.trim() ? sprint.name.trim() : sprint.id.slice(0, 8);
    sprintNameById.set(sprint.id, name);
  }

  const requestedSprintId = params.filters?.sprint_id ?? params.period.sprint_id ?? null;
  let metricSprint: AnalyticsSprintRow | null = null;
  if (requestedSprintId) {
    metricSprint = sprints.find((sprint) => sprint.id === requestedSprintId) ?? null;
  } else {
    metricSprint = pickPrimarySprint(
      sprints.filter((sprint) => sprint.status === 'active' || sprint.status === 'planning'),
    );
  }

  const sprintStats = metricSprint
    ? buildSprintInfo(metricSprint, baseTasks, spOf, spEnabled, now)
    : null;

  const tasksForFlow: FlowMetricsTask[] = baseTasks.map((task) => ({
    id: task.id,
    workspace_id: task.workspace_id,
    column: task.column,
    assigned_to: task.assigned_to ?? null,
    reviewer_id: task.reviewer_id ?? null,
    handoff_to: task.handoff_to ?? null,
    cognitive_weight: task.cognitive_weight ?? null,
    is_inbox: task.is_inbox === true,
    is_blocked: task.is_blocked === true,
    needs_human: task.needs_human === true,
    moved_to_column_at: task.moved_to_column_at ?? null,
    story_points: spOf(task.id),
    sprint_id: task.sprint_id ?? null,
  }));
  const workersForFlow: FlowMetricsWorker[] = workersActive.map((worker) => ({
    id: worker.id,
    workspace_id: worker.workspace_id ?? params.workspaceId,
    type: worker.type === 'agent' ? 'agent' : 'human',
    display_name: worker.display_name || worker.id.slice(0, 8),
    role: worker.role ?? null,
    role_title: worker.role_title ?? null,
    source_id: worker.source_id ?? null,
  }));
  const flow = buildFlowMetrics({
    workspaceId: params.workspaceId,
    tasks: tasksForFlow,
    workers: workersForFlow,
    reviewBacklogRows: base.reviewBacklogRows ?? [],
    stuckTaskRows: base.stuckTaskRows ?? [],
    orphanBlockerRows: base.orphanBlockerRows ?? [],
    pendingEscalationRows: base.pendingEscalationRows ?? [],
    enrichmentRows: base.enrichments ?? [],
    reworkRows: (history.reworkRows ?? []).map((row) => ({
      ...row,
      from_column: row.from_column ?? '',
      to_column: row.to_column ?? '',
    })),
    velocityWindowDays: settings.velocity_window_days ?? 14,
    enableCognitiveBudget: settings.enable_cognitive_budget ?? true,
    storyPointsConfig: settings.story_points_config,
    flowConfig: settings.flow_config ?? null,
    sprint: sprintStats ? sprintStats.info : null,
    sprintEnabled,
  });
  const taskEntities = baseTasks.map(
    (task) =>
      ({
        id: task.id,
        assigned_to: task.assigned_to ?? null,
        column: task.column,
        sprint_id: task.sprint_id ?? null,
        is_inbox: task.is_inbox === true,
        story_points: spOf(task.id),
      }) as unknown as TaskEntity,
  );

  const orphanIds = new Set((base.orphanBlockerRows ?? []).map((row) => row.id));
  const activeTasks = baseTasks.filter((task) => task.column !== 'done');
  const overdueTasks = activeTasks
    .map((task) => {
      const deadlineMs = parseMs(task.deadline);
      if (deadlineMs === null || deadlineMs >= nowMs) return null;
      return {
        task,
        days_overdue: Math.max(0, Math.floor((nowMs - deadlineMs) / DAY_MS)),
      };
    })
    .filter((entry): entry is { task: AnalyticsTaskRow; days_overdue: number } => entry !== null)
    .sort((a, b) => b.days_overdue - a.days_overdue);
  const blockedTasks = baseTasks.filter(
    (task) => task.is_blocked === true || orphanIds.has(task.id),
  );
  const unassignedTasks = activeTasks.filter((task) => !task.assigned_to);
  const movedAgoDays = (task: AnalyticsTaskRow): number | null => {
    const movedMs = parseMs(task.moved_to_column_at);
    return movedMs === null ? null : (nowMs - movedMs) / DAY_MS;
  };
  const staleTasks = activeTasks.filter((task) => {
    const days = movedAgoDays(task);
    return days !== null && days > STALE_DAYS;
  });
  const wipAgingTasks = baseTasks.filter((task) => {
    if (task.column !== 'in_progress') return false;
    const days = movedAgoDays(task);
    return days !== null && days > WIP_AGING_DAYS;
  });

  const buildPeriodValues = (
    period: ResolvedPeriod,
    completedRaw: AnalyticsHistoryRow[],
    reworkRaw: AnalyticsReworkRow[],
  ): { values: Record<string, MetricResult>; completedCount: number } => {
    const fromMs = Date.parse(period.from);
    const toMs = Date.parse(period.to);
    const completedByTask = new Map<string, number>();
    for (const row of completedRaw) {
      if (!baseIds.has(row.task_id)) continue;
      if (row.to_column !== 'done') continue;
      const ts = parseMs(row.moved_at);
      if (ts === null || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue;
      if (ts < fromMs || ts >= toMs) continue;
      const previous = completedByTask.get(row.task_id);
      if (previous === undefined || ts < previous) completedByTask.set(row.task_id, ts);
    }
    const completedIds = [...completedByTask.keys()];
    const completedCount = completedIds.length;
    let completedSp = 0;
    for (const id of completedIds) completedSp += spOf(id);

    const reworkIds = new Set<string>();
    for (const row of reworkRaw) {
      if (!baseIds.has(row.task_id)) continue;
      if (row.from_column !== 'review' || row.to_column !== 'in_progress') continue;
      const ts = parseMs(row.moved_at);
      if (ts === null || ts < fromMs || ts >= toMs) continue;
      reworkIds.add(row.task_id);
    }
    const reworkCount = reworkIds.size;
    const reworkRate =
      completedCount > 0 ? Math.min(1, Math.round((reworkCount / completedCount) * 100) / 100) : 0;

    const timelineByTask = new Map<string, AnalyticsHistoryRow[]>();
    for (const row of history.timelines ?? []) {
      if (!baseIds.has(row.task_id)) continue;
      const list = timelineByTask.get(row.task_id) ?? [];
      list.push(row);
      timelineByTask.set(row.task_id, list);
    }
    for (const list of timelineByTask.values()) {
      list.sort((a, b) => (parseMs(a.moved_at) ?? 0) - (parseMs(b.moved_at) ?? 0));
    }
    const cycleHours: number[] = [];
    const leadHours: number[] = [];
    for (const [taskId, doneMs] of completedByTask) {
      const list = timelineByTask.get(taskId) ?? [];
      let inProgressMs: number | null = null;
      for (const row of list) {
        if (row.to_column !== 'in_progress') continue;
        const ts = parseMs(row.moved_at);
        if (ts === null || ts > doneMs) continue;
        if (inProgressMs === null || ts < inProgressMs) inProgressMs = ts;
      }
      if (inProgressMs !== null) cycleHours.push((doneMs - inProgressMs) / HOUR_MS);
      const task = taskById.get(taskId);
      const createdMs = parseMs(task?.created_at ?? null);
      if (createdMs !== null) leadHours.push((doneMs - createdMs) / HOUR_MS);
    }
    const cycleAvg = round1(avgOrNull(cycleHours));
    const cycleMedian = round1(medianOrNull(cycleHours));
    const leadAvg = round1(avgOrNull(leadHours));
    const leadMedian = round1(medianOrNull(leadHours));
    const values: Record<string, MetricResult> = {
      throughput_tasks: mk('throughput_tasks', completedCount),
      throughput_sp: mk('throughput_sp', spEnabled ? round2(completedSp) : null),
      cycle_time: mk('cycle_time', cycleAvg, {
        avg_hours: cycleAvg,
        median_hours: cycleMedian,
        tasks_with_cycle: cycleHours.length,
        tasks_completed: completedCount,
      }),
      lead_time: mk('lead_time', leadAvg, {
        avg_hours: leadAvg,
        median_hours: leadMedian,
        tasks_with_value: leadHours.length,
        tasks_completed: completedCount,
      }),
      rework: mk('rework', reworkRate, {
        rework_count: reworkCount,
        completed_tasks: completedCount,
      }),
    };
    return { values, completedCount };
  };

  const buildSprintValues = (
    sprint: AnalyticsSprintRow | null,
  ): Record<'sprint_progress' | 'sprint_forecast', MetricResult> => {
    if (!sprint) {
      return {
        sprint_progress: mk('sprint_progress', null),
        sprint_forecast: mk('sprint_forecast', null),
      };
    }
    const stats = buildSprintInfo(sprint, baseTasks, spOf, spEnabled, now);
    const progress =
      spEnabled && stats.plannedSp > 0
        ? Math.round((stats.doneSp / stats.plannedSp) * 1000) / 10
        : null;
    const sprintProgress = mk('sprint_progress', progress, {
      sprint_id: sprint.id,
      name: sprint.name ?? null,
      status: sprint.status,
      planned_sp: spEnabled ? stats.plannedSp : null,
      done_sp: spEnabled ? stats.doneSp : null,
      remaining_sp: spEnabled ? round2(Math.max(0, stats.plannedSp - stats.doneSp)) : null,
      capacity: sprint.capacity ?? null,
      in_progress: stats.inProgress,
      on_review: stats.onReview,
      done_tasks: stats.doneTasks,
      total_tasks: stats.totalTasks,
      days_elapsed: stats.daysElapsed,
      total_days: stats.totalDays,
      days_left: stats.daysLeft,
    });
    let forecast: number | null = null;
    let velocityTotal = 0;
    if (spEnabled && sprint.status === 'active') {
      velocityTotal = flow.workers.reduce(
        (sum, worker) => sum + (typeof worker.sp_per_day === 'number' ? worker.sp_per_day : 0),
        0,
      );
      forecast = round1(round1(velocityTotal)! * stats.daysLeft);
    }
    const sprintForecast = mk('sprint_forecast', forecast, {
      sprint_id: sprint.id,
      days_left: stats.daysLeft,
      sp_per_day_total: spEnabled ? round1(velocityTotal) : null,
      forecast_sp: forecast,
    });
    return { sprint_progress: sprintProgress, sprint_forecast: sprintForecast };
  };

  const buildWorkerLoad = (): MetricResult => {
    let flowWorkers = flow.workers;
    const filterIds = params.filters?.assignee_ids;
    if (filterIds && filterIds.length > 0) {
      const allowed = new Set(filterIds);
      flowWorkers = flowWorkers.filter((worker) => allowed.has(worker.id));
    }
    const rows = flowWorkers
      .map((worker) => {
        const wm = buildWorkerMetrics({
          worker: {
            id: worker.id,
            spPerDay: worker.sp_per_day,
            reworkRate: worker.rework_rate,
            reworkCount: worker.rework_count,
            completedTaskCount: worker.completed_task_count,
            velocityWindowDays: worker.velocity_window_days,
          },
          tasks: taskEntities,
          sprint: sprintStats ? sprintStats.info : null,
          evaluation: { storyPointsEnabled: spEnabled },
        });
        const activeTaskCount = baseTasks.filter(
          (task) => task.assigned_to === worker.id && task.column !== 'done',
        ).length;
        return {
          worker_id: worker.id,
          display_name: worker.display_name,
          type: worker.type,
          role: worker.role ?? null,
          active_tasks: activeTaskCount,
          cognitive_load: worker.cognitive_load,
          status: worker.status,
          sp_per_day: spEnabled ? (worker.sp_per_day ?? null) : null,
          assigned_sp: spEnabled ? round2(wm.assignedSP) : null,
          forecast_sp: spEnabled ? round2(wm.forecastSP) : null,
          gap: spEnabled ? round2(wm.gap) : null,
          rework_rate: worker.rework_rate ?? 0,
          completed_tasks: worker.completed_task_count ?? 0,
        };
      })
      .sort((a, b) => {
        const av = a.assigned_sp ?? -1;
        const bv = b.assigned_sp ?? -1;
        if (bv !== av) return bv - av;
        if (b.cognitive_load !== a.cognitive_load) return b.cognitive_load - a.cognitive_load;
        return a.display_name.localeCompare(b.display_name);
      });
    return mk('worker_load', rows.length, { rows });
  };

  const buildBacklogHealth = (): MetricResult => {
    const backlogTasks = baseTasks.filter((task) => task.column === 'backlog');
    const backlogUnassigned = backlogTasks.filter((task) => !task.assigned_to).length;
    const backlogUnestimated = spEnabled
      ? backlogTasks.filter((task) => spOf(task.id) <= 0).length
      : null;
    const backlogStale = backlogTasks.filter((task) => {
      const days = movedAgoDays(task);
      return days !== null && days > STALE_DAYS;
    }).length;
    const backlogOverdue = backlogTasks.filter((task) => {
      const deadlineMs = parseMs(task.deadline);
      return deadlineMs !== null && deadlineMs < nowMs;
    }).length;
    const backlogBlocked = backlogTasks.filter(
      (task) => task.is_blocked === true || orphanIds.has(task.id),
    ).length;
    return mk('backlog_health', backlogTasks.length, {
      unassigned: backlogUnassigned,
      unestimated: backlogUnestimated,
      stale: backlogStale,
      overdue: backlogOverdue,
      blocked: backlogBlocked,
    });
  };

  const effectiveGroupBy: GroupBy | null =
    params.groupBy ?? (params.metrics.includes('distribution') ? 'column' : null);
  const groups = effectiveGroupBy
    ? buildGroups(
        baseTasks,
        effectiveGroupBy,
        limit,
        nameOf,
        sprintNameById,
        orphanIds,
        nowMs,
      )
    : null;

  const currentPeriod = buildPeriodValues(
    params.period,
    history.currentCompleted ?? [],
    history.reworkRows ?? [],
  );
  const currentSprintValues = buildSprintValues(metricSprint);

  const results: Record<string, MetricResult> = {};
  for (const id of params.metrics) {
    if (PERIOD_METRIC_IDS.includes(id)) {
      results[id] = currentPeriod.values[id];
      continue;
    }
    switch (id) {
      case 'wip':
        results.wip = mk('wip', baseTasks.filter((task) => task.column === 'in_progress').length);
        break;
      case 'in_review':
        results.in_review = mk('in_review', baseTasks.filter((task) => task.column === 'review').length);
        break;
      case 'backlog':
        results.backlog = mk('backlog', baseTasks.filter((task) => task.column === 'backlog').length);
        break;
      case 'overdue':
        results.overdue = mk('overdue', overdueTasks.length, {
          items: overdueTasks.slice(0, itemLimit).map((entry) => item(entry.task, { days_overdue: entry.days_overdue })),
        });
        break;
      case 'blocked':
        results.blocked = mk('blocked', blockedTasks.length, {
          items: blockedTasks.slice(0, itemLimit).map((task) =>
            item(task, { reason: orphanIds.has(task.id) ? 'orphan_blocker' : 'is_blocked' }),
          ),
        });
        break;
      case 'unassigned':
        results.unassigned = mk('unassigned', unassignedTasks.length, {
          items: unassignedTasks.slice(0, itemLimit).map((task) => item(task)),
        });
        break;
      case 'stale':
        results.stale = mk('stale', staleTasks.length, {
          threshold_days: STALE_DAYS,
          items: staleTasks.slice(0, itemLimit).map((task) =>
            item(task, { days_inactive: Math.floor(movedAgoDays(task) ?? 0) }),
          ),
        });
        break;
      case 'wip_aging':
        results.wip_aging = mk('wip_aging', wipAgingTasks.length, {
          threshold_days: WIP_AGING_DAYS,
          items: wipAgingTasks.slice(0, itemLimit).map((task) =>
            item(task, { days_inactive: Math.floor(movedAgoDays(task) ?? 0) }),
          ),
        });
        break;
      case 'sprint_progress':
        results.sprint_progress = currentSprintValues.sprint_progress;
        break;
      case 'sprint_forecast':
        results.sprint_forecast = currentSprintValues.sprint_forecast;
        break;
      case 'worker_load':
        results.worker_load = buildWorkerLoad();
        break;
      case 'backlog_health':
        results.backlog_health = buildBacklogHealth();
        break;
      case 'distribution':
        results.distribution = mk('distribution', groups ? groups.rows.length : 0, {
          by: effectiveGroupBy,
          rows: groups ? groups.rows : [],
          truncated: groups ? groups.truncated : false,
        });
        break;
      default:
        break;
    }
  }

  let comparison: AnalyticsComparison | null = null;
  if (params.compareRequested) {
    if (!params.comparisonPeriod) {
      warnings.add('comparison_unavailable');
    } else {
      const previousPeriod = buildPeriodValues(
        params.comparisonPeriod,
        history.previousCompleted ?? [],
        history.reworkRows ?? [],
      );
      const comparisonMetrics: Record<string, number | null> = {};
      for (const id of params.metrics) {
        if (PERIOD_METRIC_IDS.includes(id)) {
          comparisonMetrics[id] = previousPeriod.values[id]?.value ?? null;
        } else if (id === 'sprint_progress' && params.comparisonPeriod.sprint_id) {
          const previousSprint =
            sprints.find((sprint) => sprint.id === params.comparisonPeriod!.sprint_id) ?? null;
          comparisonMetrics[id] = buildSprintValues(previousSprint).sprint_progress.value;
        }
      }
      if (Object.keys(comparisonMetrics).length > 0) {
        comparison = { period: params.comparisonPeriod, metrics: comparisonMetrics };
      }
    }
  }

  const requestedMetrics = params.metrics;
  const needsStoryPoints = requestedMetrics.some(
    (id) => METRIC_CATALOG[id].requiresStoryPoints === true,
  );
  if (needsStoryPoints && !spEnabled) warnings.add('story_points_disabled');
  const requestsSprint = requestedMetrics.includes('sprint_progress') || requestedMetrics.includes('sprint_forecast');
  if (requestsSprint && !metricSprint) warnings.add('no_active_sprint');
  if (requestedMetrics.includes('sprint_forecast') && metricSprint && metricSprint.status !== 'active') {
    warnings.add('no_active_sprint');
  }
  const requestsPeriod = requestedMetrics.some((id) => PERIOD_METRIC_IDS.includes(id));
  if (requestsPeriod && currentPeriod.completedCount === 0) {
    warnings.add('no_completed_tasks_in_period');
  }
  const cycleDetails = results.cycle_time?.details;
  if (
    requestedMetrics.includes('cycle_time') &&
    currentPeriod.completedCount > 0 &&
    Number(cycleDetails?.tasks_with_cycle ?? 0) === 0
  ) {
    warnings.add('cycle_time_unavailable');
  }
  const leadDetails = results.lead_time?.details;
  if (
    requestedMetrics.includes('lead_time') &&
    currentPeriod.completedCount > 0 &&
    Number(leadDetails?.tasks_with_value ?? 0) === 0
  ) {
    warnings.add('lead_time_unavailable');
  }
  if (allTasks.length === 0) warnings.add('empty_board');
  else if (baseTasks.length === 0) warnings.add('no_tasks_match_filters');
  if (effectiveGroupBy === 'tag' && requestedMetrics.includes('distribution')) {
    warnings.add('tag_tasks_counted_per_tag');
  }

  const definitions: Record<string, string> = {};
  for (const id of params.metrics) {
    definitions[id] = METRIC_CATALOG[id].description;
  }

  return {
    workspace_id: params.workspaceId,
    generated_at: now.toISOString(),
    timezone: 'UTC',
    data_as_of: now.toISOString(),
    period: params.period,
    comparison_period: params.comparisonPeriod,
    metrics: results,
    comparison,
    groups: groups ? { by: groups.by, rows: groups.rows, truncated: groups.truncated } : null,
    warnings: [...warnings],
    definitions,
  };
}

interface QueryResultLike {
  data?: unknown;
  error?: unknown;
}

async function fetchPagedHistory<T>(
  ids: string[],
  build: (chunk: string[]) => any,
): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  let truncated = false;
  for (let i = 0; i < ids.length; i += HISTORY_CHUNK) {
    const chunk = ids.slice(i, i + HISTORY_CHUNK);
    for (let offset = 0; offset < MAX_HISTORY_ROWS; offset += HISTORY_PAGE) {
      const baseQuery = build(chunk);
      const hasRange = baseQuery && typeof baseQuery.range === 'function';
      const query = hasRange ? baseQuery.range(offset, offset + HISTORY_PAGE - 1) : baseQuery;
      const res = (await query) as QueryResultLike;
      if (res?.error) {
        throw internalError('Failed to load board analytics history.');
      }
      const page = Array.isArray(res?.data) ? (res.data as T[]) : [];
      rows.push(...page);
      if (!hasRange || page.length < HISTORY_PAGE) break;
      if (offset + HISTORY_PAGE >= MAX_HISTORY_ROWS) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  return { rows, truncated };
}

export async function loadBoardAnalytics(
  request: BoardAnalyticsRequest,
): Promise<BoardAnalyticsResult> {
  const validated = validateMetricList(request.metrics);
  if (!validated.ok) throw invalidParams(validated.error);
  if (request.group_by !== undefined && request.group_by !== null && !isGroupBy(request.group_by)) {
    throw invalidParams('group_by must be one of: ' + GROUP_BY_OPTIONS.join(', ') + '.');
  }
  if (
    request.compare !== undefined &&
    request.compare !== null &&
    request.compare !== 'previous_period' &&
    request.compare !== 'previous_sprint'
  ) {
    throw invalidParams('compare must be previous_period or previous_sprint.');
  }
  const parsedPeriod = parsePeriodInput(request.period);
  if (!parsedPeriod.ok) throw invalidParams(parsedPeriod.error);
  const requestedLimit = request.limit;
  if (
    requestedLimit !== undefined &&
    (typeof requestedLimit !== 'number' ||
      !Number.isInteger(requestedLimit) ||
      requestedLimit < 1 ||
      requestedLimit > MAX_LIMIT)
  ) {
    throw invalidParams('limit must be an integer between 1 and ' + MAX_LIMIT + '.');
  }
  const limit = requestedLimit ?? DEFAULT_LIMIT;
  const filters: AnalyticsFilters = request.filters ?? {};
  const now = request.now ?? new Date();
  const nowMs = now.getTime();
  const supabase = (request.supabase ?? getSupabaseClient()) as any;

  const [
    workspaceRes,
    settingsRes,
    sprintsRes,
    workersRes,
    tasksRes,
    enrichmentsRes,
    reviewRes,
    stuckRes,
    orphanRes,
    escalationsRes,
  ] = await Promise.all([
    supabase.from('workspaces').select('task_prefix').eq('id', request.workspaceId).maybeSingle(),
    supabase
      .from('workspace_settings')
      .select('story_points_config, flow_config, enable_cognitive_budget, velocity_window_days')
      .eq('workspace_id', request.workspaceId)
      .maybeSingle(),
    supabase
      .from('sprints')
      .select('id, workspace_id, name, goal, start_date, end_date, capacity, status, created_at')
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('workers')
      .select('id, workspace_id, type, display_name, role, role_title, source_id, is_active')
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('tasks')
      .select(
        'id, workspace_id, full_id, task_number, title, column, priority, tags, deadline, created_at, moved_to_column_at, assigned_to, reviewer_id, handoff_to, sprint_id, parent_task_id, is_inbox, is_blocked, needs_human, cognitive_weight',
      )
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('task_enrichments')
      .select('task_id, story_points')
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('review_backlog')
      .select('reviewer_id, reviewer_name, review_count, workspace_id')
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('stuck_tasks')
      .select('id, title, column, assigned_to, assignee_name, hours_stuck, workspace_id')
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('orphan_blockers')
      .select('id, title, column, assigned_to, assignee_name, hours_blocked, workspace_id')
      .eq('workspace_id', request.workspaceId),
    supabase
      .from('pending_escalations')
      .select('id, title, escalation_reason, workspace_id, assigned_agent, hours_pending')
      .eq('workspace_id', request.workspaceId),
  ]);

  const results = [
    workspaceRes,
    settingsRes,
    sprintsRes,
    workersRes,
    tasksRes,
    enrichmentsRes,
    reviewRes,
    stuckRes,
    orphanRes,
    escalationsRes,
  ];
  if (results.some((result) => result?.error)) {
    console.error(
      'loadBoardAnalytics: data query error',
      results.map((result) => (result?.error ? result.error.message ?? result.error : null)),
    );
    throw internalError('Failed to load board analytics.');
  }

  const base: AnalyticsBaseData = {
    workspace: (workspaceRes?.data ?? null) as AnalyticsBaseData['workspace'],
    settings: (settingsRes?.data ?? null) as AnalyticsSettings | null,
    sprints: ((sprintsRes?.data ?? []) as AnalyticsSprintRow[]).map((row) => ({
      ...row,
      workspace_id: row.workspace_id ?? request.workspaceId,
    })),
    workers: (workersRes?.data ?? []) as AnalyticsWorkerRow[],
    tasks: (tasksRes?.data ?? []) as AnalyticsTaskRow[],
    enrichments: (enrichmentsRes?.data ?? []) as Array<{ task_id: string; story_points: number | null }>,
    reviewBacklogRows: (reviewRes?.data ?? []) as ReviewBacklogRow[],
    stuckTaskRows: (stuckRes?.data ?? []) as StuckTaskRow[],
    orphanBlockerRows: (orphanRes?.data ?? []) as OrphanBlockerRow[],
    pendingEscalationRows: (escalationsRes?.data ?? []) as PendingEscalationRow[],
  };

  const periodRes = resolvePeriod(parsedPeriod.period, now, base.sprints);
  if (!periodRes.ok) throw invalidParams('period: ' + periodRes.error);
  const period = periodRes.period;
  const compare = request.compare ?? null;
  const comparisonPeriod = compare ? resolveComparisonPeriod(compare, period, base.sprints) : null;

  const baseTasks = filterAnalyticsTasks(base.tasks, filters);
  const baseIds = baseTasks.map((task) => task.id);
  const assignedByTask = new Map(baseTasks.map((task) => [task.id, task.assigned_to ?? '']));

  let historyTruncated = false;
  const historyQuery = async (
    ids: string[],
    build: (chunk: string[]) => any,
  ): Promise<AnalyticsHistoryRow[]> => {
    if (ids.length === 0) return [];
    const { rows, truncated } = await fetchPagedHistory<AnalyticsHistoryRow>(ids, build);
    if (truncated) historyTruncated = true;
    return rows;
  };
  const selectHistory = 'id, task_id, from_column, to_column, moved_at';
  const orderHistory = (query: any): any =>
    query.order('moved_at', { ascending: true }).order('id', { ascending: true });

  const currentCompleted = await historyQuery(baseIds, (chunk) =>
    orderHistory(
      supabase
        .from('task_column_history')
        .select(selectHistory)
        .in('task_id', chunk)
        .eq('to_column', 'done')
        .gte('moved_at', period.from)
        .lt('moved_at', period.to),
    ),
  );
  const previousCompleted = comparisonPeriod
    ? await historyQuery(baseIds, (chunk) =>
        orderHistory(
          supabase
            .from('task_column_history')
            .select(selectHistory)
            .in('task_id', chunk)
            .eq('to_column', 'done')
            .gte('moved_at', comparisonPeriod.from)
            .lt('moved_at', comparisonPeriod.to),
        ),
      )
    : [];

  const completedIds = [
    ...new Set([...currentCompleted, ...previousCompleted].map((row) => row.task_id)),
  ];
  const timelines = await historyQuery(completedIds, (chunk) =>
    orderHistory(
      supabase
        .from('task_column_history')
        .select(selectHistory)
        .in('task_id', chunk),
    ),
  );

  const velocityWindowDays =
    typeof base.settings?.velocity_window_days === 'number' &&
    Number.isFinite(base.settings.velocity_window_days)
      ? Math.max(1, Math.round(base.settings.velocity_window_days))
      : 14;
  const earliestCandidates = [Date.parse(period.from), nowMs - velocityWindowDays * DAY_MS];
  if (comparisonPeriod) earliestCandidates.push(Date.parse(comparisonPeriod.from));
  const finiteCandidates = earliestCandidates.filter((value) => Number.isFinite(value));
  const earliestReworkMs = finiteCandidates.length > 0 ? Math.min(...finiteCandidates) : nowMs - 14 * DAY_MS;
  const reworkRaw = await historyQuery(baseIds, (chunk) =>
    orderHistory(
      supabase
        .from('task_column_history')
        .select(selectHistory)
        .in('task_id', chunk)
        .eq('from_column', 'review')
        .eq('to_column', 'in_progress')
        .gte('moved_at', new Date(earliestReworkMs).toISOString()),
    ),
  );
  const reworkRows: AnalyticsReworkRow[] = reworkRaw.map((row) => ({
    ...row,
    worker_id: assignedByTask.get(row.task_id) ?? '',
  }));

  const history: AnalyticsHistoryData = {
    currentCompleted,
    previousCompleted,
    timelines,
    reworkRows,
  };

  return computeBoardAnalytics(base, history, {
    workspaceId: request.workspaceId,
    metrics: validated.metrics,
    period,
    comparisonPeriod,
    compareRequested: compare,
    filters,
    groupBy: request.group_by ?? null,
    limit,
    now,
    warnings: historyTruncated ? ['history_truncated'] : undefined,
  });
}
