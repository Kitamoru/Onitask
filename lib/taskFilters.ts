/**
 * taskFilters — канонический разбор и проверка фильтров задач.
 *
 * Один и тот же модуль используют серверный поиск (/api/search),
 * клиентский UI фильтров и тесты. Семантика matchesTaskFilters повторяет
 * SQL-условия RPC search_tasks_lexical (миграция 190).
 */

export type TaskDeadlineState = 'overdue' | 'today' | 'week' | 'none';
export type TaskTagsMode = 'any' | 'all';

export interface TaskFilters {
  assignee_ids?: string[];
  /** 192: человек участвует в задаче в любой роли (исполнитель/постановщик/проверяющий/handoff). */
  involved_worker_ids?: string[];
  unassigned?: boolean;
  columns?: string[];
  priorities?: string[];
  tags?: string[];
  tags_mode?: TaskTagsMode;
  deadline_state?: TaskDeadlineState;
  deadline_from?: string;
  deadline_to?: string;
  sprint_id?: string;
}

export interface FilterableTask {
  assigned_to?: string | null;
  created_by?: string | null;
  reviewer_id?: string | null;
  handoff_to?: string | null;
  column?: string | null;
  priority?: string | null;
  tags?: string[] | null;
  deadline?: string | null;
  sprint_id?: string | null;
}

export const TASK_COLUMNS = ['backlog', 'in_progress', 'review', 'done'] as const;
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const TASK_DEADLINE_STATES: TaskDeadlineState[] = ['overdue', 'today', 'week', 'none'];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TAGS = 20;
const MAX_TAG_LEN = 32;

export type ParseTaskFiltersResult =
  | { ok: true; filters: TaskFilters; active: boolean }
  | { ok: false; error: string };

function readStringArray(
  raw: unknown,
  field: string,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, values: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `Поле "${field}" должно быть массивом` };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: `Поле "${field}" должно содержать строки` };
    }
    const value = item.trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return { ok: true, values: out };
}

export function parseTaskFilters(raw: unknown): ParseTaskFiltersResult {
  if (raw === undefined || raw === null) {
    return { ok: true, filters: {}, active: false };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Поле "filters" должно быть объектом' };
  }
  const input = raw as Record<string, unknown>;
  const filters: TaskFilters = {};

  const assignees = readStringArray(input.assignee_ids, 'assignee_ids');
  if (!assignees.ok) return assignees;
  if (assignees.values.length > 0) {
    const ids: string[] = [];
    for (const id of assignees.values) {
      if (!UUID_RE.test(id)) return { ok: false, error: 'Некорректный ID исполнителя в фильтре' };
      ids.push(id.toLowerCase());
    }
    filters.assignee_ids = ids;
  }

  const involved = readStringArray(input.involved_worker_ids, 'involved_worker_ids');
  if (!involved.ok) return involved;
  if (involved.values.length > 0) {
    const ids: string[] = [];
    for (const id of involved.values) {
      if (!UUID_RE.test(id)) {
        return { ok: false, error: 'Некорректный ID участника в фильтре' };
      }
      ids.push(id.toLowerCase());
    }
    filters.involved_worker_ids = ids;
  }

  if (input.unassigned !== undefined) {
    if (typeof input.unassigned !== 'boolean') {
      return { ok: false, error: 'Поле "unassigned" должно быть boolean' };
    }
    if (input.unassigned) filters.unassigned = true;
  }

  const columns = readStringArray(input.columns, 'columns');
  if (!columns.ok) return columns;
  if (columns.values.length > 0) {
    for (const col of columns.values) {
      if (!(TASK_COLUMNS as readonly string[]).includes(col)) {
        return { ok: false, error: 'Недопустимая колонка в фильтре' };
      }
    }
    filters.columns = columns.values;
  }

  const priorities = readStringArray(input.priorities, 'priorities');
  if (!priorities.ok) return priorities;
  if (priorities.values.length > 0) {
    for (const p of priorities.values) {
      if (!(TASK_PRIORITIES as readonly string[]).includes(p)) {
        return { ok: false, error: 'Недопустимый приоритет в фильтре' };
      }
    }
    filters.priorities = priorities.values;
  }

  const tags = readStringArray(input.tags, 'tags');
  if (!tags.ok) return tags;
  if (tags.values.length > MAX_TAGS) {
    return { ok: false, error: `Не более ${MAX_TAGS} тегов в фильтре` };
  }
  if (tags.values.some((t) => t.length > MAX_TAG_LEN)) {
    return { ok: false, error: 'Слишком длинный тег в фильтре' };
  }
  if (tags.values.length > 0) filters.tags = tags.values;

  if (input.tags_mode !== undefined) {
    if (input.tags_mode !== 'any' && input.tags_mode !== 'all') {
      return { ok: false, error: 'tags_mode должен быть any или all' };
    }
    filters.tags_mode = input.tags_mode;
  }

  if (input.deadline_state !== undefined && input.deadline_state !== null && input.deadline_state !== '') {
    if (
      typeof input.deadline_state !== 'string' ||
      !TASK_DEADLINE_STATES.includes(input.deadline_state as TaskDeadlineState)
    ) {
      return { ok: false, error: 'Недопустимый дедлайн-фильтр' };
    }
    filters.deadline_state = input.deadline_state as TaskDeadlineState;
  }

  for (const field of ['deadline_from', 'deadline_to'] as const) {
    const value = input[field];
    if (value !== undefined && value !== null && value !== '') {
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        return { ok: false, error: `Некорректная дата в ${field}` };
      }
      filters[field] = value;
    }
  }
  if (
    filters.deadline_from &&
    filters.deadline_to &&
    Date.parse(filters.deadline_from) > Date.parse(filters.deadline_to)
  ) {
    return { ok: false, error: 'deadline_from позже deadline_to' };
  }

  if (input.sprint_id !== undefined && input.sprint_id !== null && input.sprint_id !== '') {
    if (typeof input.sprint_id !== 'string' || !UUID_RE.test(input.sprint_id.trim())) {
      return { ok: false, error: 'Некорректный ID спринта в фильтре' };
    }
    filters.sprint_id = input.sprint_id.trim().toLowerCase();
  }

  return { ok: true, filters, active: hasActiveFilters(filters) };
}

export function hasActiveFilters(filters: TaskFilters | null | undefined): boolean {
  if (!filters) return false;
  return Boolean(
    filters.unassigned ||
      (filters.assignee_ids && filters.assignee_ids.length > 0) ||
      (filters.involved_worker_ids && filters.involved_worker_ids.length > 0) ||
      (filters.columns && filters.columns.length > 0) ||
      (filters.priorities && filters.priorities.length > 0) ||
      (filters.tags && filters.tags.length > 0) ||
      filters.deadline_state ||
      filters.deadline_from ||
      filters.deadline_to ||
      filters.sprint_id,
  );
}

export function countActiveFilters(filters: TaskFilters | null | undefined): number {
  if (!filters) return 0;
  let n = 0;
  if (
    filters.unassigned ||
    (filters.assignee_ids && filters.assignee_ids.length > 0) ||
    (filters.involved_worker_ids && filters.involved_worker_ids.length > 0)
  )
    n += 1;
  if (filters.columns && filters.columns.length > 0) n += 1;
  if (filters.priorities && filters.priorities.length > 0) n += 1;
  if (filters.tags && filters.tags.length > 0) n += 1;
  if (filters.deadline_state || filters.deadline_from || filters.deadline_to) n += 1;
  if (filters.sprint_id) n += 1;
  return n;
}

/** Та же семантика, что WHERE в search_tasks_lexical (190). */
export function matchesTaskFilters(
  task: FilterableTask,
  filters: TaskFilters,
  now: Date = new Date(),
): boolean {
  if (filters.unassigned) {
    if (task.assigned_to != null) return false;
  } else if (filters.assignee_ids && filters.assignee_ids.length > 0) {
    if (!task.assigned_to || !filters.assignee_ids.includes(task.assigned_to)) return false;
  }

  if (filters.involved_worker_ids && filters.involved_worker_ids.length > 0) {
    const ids = filters.involved_worker_ids;
    const involved =
      (task.assigned_to && ids.includes(task.assigned_to)) ||
      (task.created_by && ids.includes(task.created_by)) ||
      (task.reviewer_id && ids.includes(task.reviewer_id)) ||
      (task.handoff_to && ids.includes(task.handoff_to));
    if (!involved) return false;
  }

  if (filters.columns && filters.columns.length > 0) {
    if (!task.column || !filters.columns.includes(task.column)) return false;
  }
  if (filters.priorities && filters.priorities.length > 0) {
    if (!task.priority || !filters.priorities.includes(task.priority)) return false;
  }
  if (filters.tags && filters.tags.length > 0) {
    const taskTags = task.tags ?? [];
    const mode = filters.tags_mode ?? 'any';
    const matched =
      mode === 'all'
        ? filters.tags.every((t) => taskTags.includes(t))
        : filters.tags.some((t) => taskTags.includes(t));
    if (!matched) return false;
  }
  if (filters.sprint_id) {
    if (task.sprint_id !== filters.sprint_id) return false;
  }

  if (filters.deadline_state) {
    const deadline = task.deadline ? new Date(task.deadline) : null;
    if (filters.deadline_state === 'none') {
      if (deadline) return false;
    } else {
      if (!deadline) return false;
      if (filters.deadline_state === 'overdue') {
        if (!(deadline.getTime() < now.getTime() && task.column !== 'done')) return false;
      } else if (filters.deadline_state === 'today') {
        const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const end = start + 24 * 60 * 60 * 1000;
        if (!(deadline.getTime() >= start && deadline.getTime() < end)) return false;
      } else if (filters.deadline_state === 'week') {
        const end = now.getTime() + 7 * 24 * 60 * 60 * 1000;
        if (!(deadline.getTime() >= now.getTime() && deadline.getTime() < end)) return false;
      }
    }
  }

  if (filters.deadline_from || filters.deadline_to) {
    if (!task.deadline) return false;
    const t = Date.parse(task.deadline);
    if (filters.deadline_from && t < Date.parse(filters.deadline_from)) return false;
    if (filters.deadline_to && t > Date.parse(filters.deadline_to)) return false;
  }

  return true;
}

export function mergeTaskFilters(a: TaskFilters, b: TaskFilters): TaskFilters {
  const out: TaskFilters = { ...a, ...b };
  const arrayKeys = ['assignee_ids', 'involved_worker_ids', 'columns', 'priorities', 'tags'] as const;
  for (const key of arrayKeys) {
    const merged = Array.from(new Set([...(a[key] ?? []), ...(b[key] ?? [])]));
    if (merged.length > 0) out[key] = merged;
    else delete out[key];
  }
  if (out.unassigned !== true) delete out.unassigned;
  if (!out.tags_mode || out.tags_mode === 'any') delete out.tags_mode;
  if (!out.deadline_state) delete out.deadline_state;
  if (!out.deadline_from) delete out.deadline_from;
  if (!out.deadline_to) delete out.deadline_to;
  if (!out.sprint_id) delete out.sprint_id;
  return out;
}
