// lib/domain/agent/sprintTools.ts
// Read-only инструменты спринтов (MCP + ассистент):
//   get_sprints, get_active_sprint, get_sprint_report, suggest_sprint_scope.
// Никаких записей в БД. get_sprint_report переиспользует ядро отчётов
// (loadBoardAnalytics), расчёты дней/SP — существующие хелперы.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import { computeSprintDays } from '@/lib/sprintDays';
import { pickPrimarySprint } from '@/lib/sprintSelection';
import { normalizeStoryPointsConfig } from '@/lib/storyPoints';
import { getSprintTaskStats } from '@/lib/server/flowMetrics';
import { loadBoardAnalytics } from '@/lib/server/reporting/loadBoardAnalytics';

type SprintStatus = 'planning' | 'active' | 'completed';
const SPRINT_STATUSES: SprintStatus[] = ['planning', 'active', 'completed'];

export interface SprintRow {
  id: string;
  workspace_id?: string;
  name: string | null;
  goal: string | null;
  start_date: string;
  end_date: string;
  capacity: number | null;
  status: string;
  created_at?: string | null;
}

interface SprintTaskRow {
  id: string;
  sprint_id: string | null;
  column: string;
  assigned_to: string | null;
  parent_task_id?: string | null;
  is_inbox?: boolean | null;
  priority?: string | null;
  title?: string | null;
  full_id?: string | null;
  deadline?: string | null;
  cognitive_weight?: number | null;
  created_at?: string | null;
  moved_to_column_at?: string | null;
  is_blocked?: boolean | null;
}

interface SprintWorkerRow {
  id: string;
  display_name?: string | null;
  type?: string | null;
}

interface SprintData {
  spEnabled: boolean;
  settings: { flow_config?: Record<string, unknown> | null };
  sprints: SprintRow[];
  tasks: SprintTaskRow[];
  spByTask: Map<string, number>;
  workers: SprintWorkerRow[];
  orphanIds: Set<string>;
  now: Date;
}

export interface SprintSummary {
  id: string;
  name: string;
  goal: string | null;
  start_date: string;
  end_date: string;
  capacity: number | null;
  status: string;
  days_elapsed: number;
  total_days: number;
  days_left: number;
  tasks_total: number;
  tasks_done: number;
  tasks_open: number;
  in_progress: number;
  on_review: number;
  planned_sp: number | null;
  done_sp: number | null;
  progress_percent: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function loadSprintData(
  supabase: any,
  workspaceId: string,
  now: Date,
): Promise<SprintData> {
  const [settingsRes, sprintsRes, tasksRes, enrichRes, workersRes, orphanRes] = await Promise.all([
    supabase
      .from('workspace_settings')
      .select('story_points_config, flow_config')
      .eq('workspace_id', workspaceId)
      .maybeSingle(),
    supabase
      .from('sprints')
      .select('id, workspace_id, name, goal, start_date, end_date, capacity, status, created_at')
      .eq('workspace_id', workspaceId)
      .order('start_date', { ascending: false }),
    supabase
      .from('tasks')
      .select(
        'id, sprint_id, column, assigned_to, parent_task_id, is_inbox, priority, title, full_id, deadline, cognitive_weight, created_at, moved_to_column_at, is_blocked',
      )
      .eq('workspace_id', workspaceId),
    supabase.from('task_enrichments').select('task_id, story_points').eq('workspace_id', workspaceId),
    supabase
      .from('workers')
      .select('id, display_name, type, is_active')
      .eq('workspace_id', workspaceId)
      .eq('is_active', true),
    supabase.from('orphan_blockers').select('id').eq('workspace_id', workspaceId),
  ]);
  const results = [settingsRes, sprintsRes, tasksRes, enrichRes, workersRes, orphanRes];
  if (results.some((result) => result?.error)) {
    console.error(
      'sprintTools: data query error',
      results.map((result) => (result?.error ? result.error.message ?? result.error : null)),
    );
    throw internalError('Failed to load sprint data.');
  }
  const settings = (settingsRes?.data ?? {}) as {
    story_points_config?: unknown;
    flow_config?: Record<string, unknown> | null;
  };
  const spByTask = new Map<string, number>();
  for (const row of (enrichRes?.data ?? []) as Array<Record<string, unknown>>) {
    spByTask.set(String(row.task_id), num(row.story_points));
  }
  return {
    spEnabled: normalizeStoryPointsConfig(settings.story_points_config).enabled,
    settings: { flow_config: settings.flow_config ?? null },
    sprints: (sprintsRes?.data ?? []) as SprintRow[],
    tasks: (tasksRes?.data ?? []) as SprintTaskRow[],
    spByTask,
    workers: (workersRes?.data ?? []) as SprintWorkerRow[],
    orphanIds: new Set(((orphanRes?.data ?? []) as Array<Record<string, unknown>>).map((row) => String(row.id))),
    now,
  };
}

function buildSprintSummary(row: SprintRow, data: SprintData): SprintSummary {
  const days = computeSprintDays(row.start_date, row.end_date, data.now);
  const stats = getSprintTaskStats(
    data.tasks.map((task) => ({ id: task.id, sprint_id: task.sprint_id, column: task.column })),
    row.id,
  );
  const sprintTasks = data.tasks.filter((task) => task.sprint_id === row.id);
  const doneTaskIds = new Set(
    sprintTasks.filter((task) => task.column === 'done').map((task) => task.id),
  );
  const plannedSp = data.spEnabled
    ? round2(stats.taskIds.reduce((sum, id) => sum + (data.spByTask.get(id) ?? 0), 0))
    : null;
  const doneSp = data.spEnabled
    ? round2([...doneTaskIds].reduce((sum, id) => sum + (data.spByTask.get(id) ?? 0), 0))
    : null;
  const progress =
    data.spEnabled && plannedSp !== null && plannedSp > 0 && doneSp !== null
      ? round1((doneSp / plannedSp) * 100)
      : null;
  return {
    id: row.id,
    name: row.name || '',
    goal: row.goal ?? null,
    start_date: row.start_date,
    end_date: row.end_date,
    capacity: row.capacity ?? null,
    status: row.status,
    days_elapsed: days.daysElapsed,
    total_days: days.totalDays,
    days_left: Math.max(0, days.totalDays - days.daysElapsed),
    tasks_total: stats.taskIds.length,
    tasks_done: stats.doneTasks,
    tasks_open: stats.taskIds.length - stats.doneTasks,
    in_progress: sprintTasks.filter((task) => task.column === 'in_progress').length,
    on_review: sprintTasks.filter((task) => task.column === 'review').length,
    planned_sp: plannedSp,
    done_sp: doneSp,
    progress_percent: progress,
  };
}

export interface GetSprintsParams {
  key: AgentKeyContext;
  agentName?: string;
  status?: unknown;
  limit?: unknown;
  now?: Date;
}

export async function getSprints(
  params: GetSprintsParams,
): Promise<DomainResult<{ sprints: SprintSummary[]; total: number }>> {
  try {
    let status: SprintStatus | null = null;
    if (params.status !== undefined && params.status !== null) {
      if (typeof params.status !== 'string' || !SPRINT_STATUSES.includes(params.status as SprintStatus)) {
        throw invalidParams('status must be planning, active or completed.');
      }
      status = params.status as SprintStatus;
    }
    let limit = 20;
    if (params.limit !== undefined && params.limit !== null) {
      if (
        typeof params.limit !== 'number' ||
        !Number.isInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > 50
      ) {
        throw invalidParams('limit must be an integer between 1 and 50.');
      }
      limit = params.limit;
    }
    const supabase = getSupabaseClient() as any;
    const now = params.now ?? new Date();
    const data = await loadSprintData(supabase, params.key.workspaceId, now);
    const filtered = status ? data.sprints.filter((row) => row.status === status) : data.sprints;
    const summaries = filtered.slice(0, limit).map((row) => buildSprintSummary(row, data));
    return { success: true, sprints: summaries, total: filtered.length };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('getSprints: unexpected error', error);
    throw internalError('Failed to load sprints.');
  }
}

export interface GetActiveSprintParams {
  key: AgentKeyContext;
  agentName?: string;
  now?: Date;
}

export async function getActiveSprint(
  params: GetActiveSprintParams,
): Promise<DomainResult<{ sprint: SprintSummary | null; message: string | null }>> {
  try {
    const supabase = getSupabaseClient() as any;
    const now = params.now ?? new Date();
    const data = await loadSprintData(supabase, params.key.workspaceId, now);
    const active = pickPrimarySprint(data.sprints.filter((row) => row.status === 'active'));
    if (!active) {
      return { success: true, sprint: null, message: 'No active sprint.' };
    }
    return { success: true, sprint: buildSprintSummary(active, data), message: null };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('getActiveSprint: unexpected error', error);
    throw internalError('Failed to load active sprint.');
  }
}

const SPRINT_REPORT_METRICS = [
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
] as const;

export interface GetSprintReportParams {
  key: AgentKeyContext;
  agentName?: string;
  sprint_id?: unknown;
  now?: Date;
}

export async function getSprintReport(
  params: GetSprintReportParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    let sprintId: string | null = null;
    if (params.sprint_id !== undefined && params.sprint_id !== null) {
      if (typeof params.sprint_id !== 'string' || !params.sprint_id.trim()) {
        throw invalidParams('sprint_id must be a non-empty string.');
      }
      sprintId = params.sprint_id.trim();
    }
    const supabase = getSupabaseClient() as any;
    const now = params.now ?? new Date();
    const data = await loadSprintData(supabase, params.key.workspaceId, now);
    let sprint: SprintRow | null = null;
    if (sprintId) {
      sprint = data.sprints.find((row) => row.id === sprintId) ?? null;
      if (!sprint) throw invalidParams('Sprint not found.');
    } else {
      sprint = pickPrimarySprint(data.sprints.filter((row) => row.status === 'active'));
      if (!sprint) throw invalidParams('No active sprint. Provide sprint_id.');
    }
    const summary = buildSprintSummary(sprint, data);
    const analytics = await loadBoardAnalytics({
      workspaceId: params.key.workspaceId,
      metrics: [...SPRINT_REPORT_METRICS],
      period: { type: 'custom', from: sprint.start_date, to: sprint.end_date },
      compare: null,
      filters: { sprint_id: sprint.id },
      group_by: null,
      limit: 20,
      now,
    });
    return {
      success: true,
      sprint: summary,
      period: analytics.period,
      metrics: analytics.metrics,
      warnings: analytics.warnings,
      generated_at: analytics.generated_at,
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('getSprintReport: unexpected error', error);
    throw internalError('Failed to build sprint report.');
  }
}

export interface SuggestSprintScopeParams {
  key: AgentKeyContext;
  agentName?: string;
  sprint_id?: unknown;
  candidate_limit?: unknown;
  include_blocked?: unknown;
  capacity_override?: unknown;
  now?: Date;
}

const PRIORITY_SCORE: Record<string, number> = {
  critical: 100,
  high: 60,
  medium: 30,
  low: 10,
};

export async function suggestSprintScope(
  params: SuggestSprintScopeParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    if (typeof params.sprint_id !== 'string' || !params.sprint_id.trim()) {
      throw invalidParams('sprint_id is required.');
    }
    const sprintId = params.sprint_id.trim();
    let candidateLimit = 20;
    if (params.candidate_limit !== undefined && params.candidate_limit !== null) {
      if (
        typeof params.candidate_limit !== 'number' ||
        !Number.isInteger(params.candidate_limit) ||
        params.candidate_limit < 1 ||
        params.candidate_limit > 50
      ) {
        throw invalidParams('candidate_limit must be an integer between 1 and 50.');
      }
      candidateLimit = params.candidate_limit;
    }
    let includeBlocked = false;
    if (params.include_blocked !== undefined && params.include_blocked !== null) {
      if (typeof params.include_blocked !== 'boolean') {
        throw invalidParams('include_blocked must be a boolean.');
      }
      includeBlocked = params.include_blocked;
    }
    let capacityOverride: number | null = null;
    if (params.capacity_override !== undefined && params.capacity_override !== null) {
      if (
        typeof params.capacity_override !== 'number' ||
        !Number.isFinite(params.capacity_override) ||
        params.capacity_override < 0
      ) {
        throw invalidParams('capacity_override must be a non-negative number.');
      }
      capacityOverride = params.capacity_override;
    }
    const supabase = getSupabaseClient() as any;
    const now = params.now ?? new Date();
    const nowMs = now.getTime();
    const data = await loadSprintData(supabase, params.key.workspaceId, now);
    const sprint = data.sprints.find((row) => row.id === sprintId) ?? null;
    if (!sprint) throw invalidParams('Sprint not found.');
    if (sprint.status !== 'planning' && sprint.status !== 'active') {
      throw invalidParams('Sprint must be planning or active.');
    }
    const warnings: string[] = [];
    const workerById = new Map(data.workers.map((worker) => [worker.id, worker]));

    const sprintOpenTasks = data.tasks.filter(
      (task) => task.sprint_id === sprint.id && task.column !== 'done',
    );
    const capacity = capacityOverride ?? num(sprint.capacity);
    if (capacity <= 0) warnings.push('sprint_capacity_zero');
    const plannedSp = data.spEnabled
      ? round2(sprintOpenTasks.reduce((sum, task) => sum + (data.spByTask.get(task.id) ?? 0), 0))
      : null;
    const plannedTasks = sprintOpenTasks.length;
    let remaining: number;
    if (data.spEnabled) {
      remaining = round2(Math.max(0, capacity - (plannedSp ?? 0)));
    } else {
      remaining = Math.max(0, capacity - plannedTasks);
    }

    const activeByWorker = new Map<string, number>();
    for (const task of data.tasks) {
      if (task.assigned_to && task.column !== 'done') {
        activeByWorker.set(task.assigned_to, (activeByWorker.get(task.assigned_to) ?? 0) + 1);
      }
    }

    const scoreTask = (
      task: SprintTaskRow,
    ): { score: number; reasons: string[] } => {
      const reasons: string[] = [];
      let score = PRIORITY_SCORE[String(task.priority ?? '')] ?? 5;
      if (task.priority && PRIORITY_SCORE[String(task.priority)] !== undefined) {
        reasons.push(String(task.priority));
      }
      const deadlineMs = task.deadline ? Date.parse(task.deadline) : NaN;
      if (Number.isFinite(deadlineMs)) {
        const diffDays = (deadlineMs - nowMs) / (24 * 60 * 60 * 1000);
        if (diffDays < 0) {
          score += 50;
          reasons.push('overdue');
        } else if (diffDays <= 3) {
          score += 30;
          reasons.push('due_soon_3d');
        } else if (diffDays <= 7) {
          score += 15;
          reasons.push('due_soon_7d');
        }
      }
      const ageRef = task.moved_to_column_at ?? task.created_at ?? null;
      const ageMs = ageRef ? Date.parse(ageRef) : NaN;
      if (Number.isFinite(ageMs)) {
        const ageDays = (nowMs - ageMs) / (24 * 60 * 60 * 1000);
        if (ageDays > 7) {
          score += Math.min(20, Math.floor(ageDays) * 2);
          reasons.push('stale_7d_plus');
        }
      }
      const weight = Math.max(0, Math.min(3, Number(task.cognitive_weight ?? 0)));
      if (weight < 3) {
        score += (3 - weight) * 2;
        reasons.push('low_cognitive_weight');
      }
      const sp = data.spByTask.get(task.id) ?? 0;
      if (data.spEnabled && sp > 0) {
        score += 5;
        reasons.push('has_sp');
      }
      if (task.assigned_to) {
        const load = activeByWorker.get(task.assigned_to) ?? 0;
        if (load > 0) score -= load * 2;
      }
      return { score: round1(score), reasons };
    };

    const backlog = data.tasks.filter(
      (task) =>
        (task.column ?? '') === 'backlog' &&
        task.is_inbox !== true &&
        !task.parent_task_id &&
        (task.sprint_id === null || task.sprint_id === undefined),
    );
    const excluded: Array<Record<string, unknown>> = [];
    const assignable: Array<{
      task: SprintTaskRow;
      score: number;
      reasons: string[];
      blocked: boolean;
    }> = [];
    for (const task of backlog) {
      const worker = task.assigned_to ? workerById.get(task.assigned_to) : undefined;
      if (!worker) {
        if (excluded.length < 20) {
          excluded.push({
            id: task.id,
            full_id: task.full_id ?? null,
            title: task.title ?? '',
            reason: 'no_assignee',
          });
        }
        continue;
      }
      const scored = scoreTask(task);
      const blocked = task.is_blocked === true || data.orphanIds.has(task.id);
      assignable.push({ task, ...scored, blocked });
    }
    assignable.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aCreated = a.task.created_at ? Date.parse(a.task.created_at) : Infinity;
      const bCreated = b.task.created_at ? Date.parse(b.task.created_at) : Infinity;
      if (aCreated !== bCreated) return aCreated - bCreated;
      return a.task.id.localeCompare(b.task.id);
    });

    const selected: Array<Record<string, unknown>> = [];
    let selectedSp = 0;
    const considered = assignable.slice(0, candidateLimit);
    for (const candidate of considered) {
      const task = candidate.task;
      const worker = workerById.get(String(task.assigned_to))!;
      const sp = data.spEnabled ? data.spByTask.get(task.id) ?? 0 : 1;
      const cost = data.spEnabled ? (sp > 0 ? sp : 1) : 1;
      if (!includeBlocked && candidate.blocked) {
        if (excluded.length < 20) {
          excluded.push({
            id: task.id,
            full_id: task.full_id ?? null,
            title: task.title ?? '',
            reason: 'blocked',
          });
        }
        continue;
      }
      if (selected.length >= candidateLimit || cost > remaining + 1e-9) {
        if (excluded.length < 20) {
          excluded.push({
            id: task.id,
            full_id: task.full_id ?? null,
            title: task.title ?? '',
            reason: 'over_capacity',
          });
        }
        continue;
      }
      remaining = round2(remaining - cost);
      if (data.spEnabled) selectedSp = round2(selectedSp + (sp > 0 ? sp : 1));
      selected.push({
        id: task.id,
        full_id: task.full_id ?? null,
        title: task.title ?? '',
        priority: task.priority ?? null,
        sp: data.spEnabled ? sp : null,
        assignee_id: worker.id,
        assignee_name: worker.display_name ?? worker.id.slice(0, 8),
        assignee_type: worker.type ?? null,
        score: candidate.score,
        reasons: candidate.reasons,
        blocked: candidate.blocked,
      });
    }

    return {
      success: true,
      sprint: {
        id: sprint.id,
        name: sprint.name ?? '',
        status: sprint.status,
        start_date: sprint.start_date,
        end_date: sprint.end_date,
        capacity: sprint.capacity ?? null,
      },
      selected,
      excluded,
      totals: {
        capacity,
        unit: data.spEnabled ? 'sp' : 'tasks',
        planned_sp: plannedSp,
        remaining_sp: data.spEnabled ? remaining : null,
        planned_tasks: data.spEnabled ? null : plannedTasks,
        remaining_tasks: data.spEnabled ? null : remaining,
        selected_count: selected.length,
        selected_sp: data.spEnabled ? selectedSp : null,
      },
      formula:
        'score = приоритет (critical 100, high 60, medium 30, low 10) + дедлайн (просрочено +50, ≤3д +30, ≤7д +15) + залежалось >7д (до +20) + низкий cognitive_weight (до +6) + оценка SP (+5) − 2×активные задачи исполнителя; жадный отбор до остатка capacity.',
      warnings,
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('suggestSprintScope: unexpected error', error);
    throw internalError('Failed to suggest sprint scope.');
  }
}
