// src/lib/server/reporting/periods.ts
// Разрешение периодов отчётов и аналитики.
// Все границы — UTC, полуинтервал [from, to). Периоды считаются целыми
// UTC-сутками, поэтому отчёт за «сегодня» детерминирован и не зависит от
// миллисекунды запуска.

export const PERIOD_TYPES = [
  'today',
  'last_7_days',
  'last_14_days',
  'last_30_days',
  'this_week',
  'last_week',
  'current_sprint',
  'last_completed_sprint',
  'custom',
] as const;

export type PeriodType = (typeof PERIOD_TYPES)[number];

export interface PeriodInput {
  type: PeriodType;
  from?: string;
  to?: string;
}

export interface SprintPeriodRow {
  id: string;
  name?: string | null;
  status: string;
  start_date: string;
  end_date: string;
  created_at?: string | null;
}

export interface ResolvedPeriod {
  type: PeriodType;
  from: string;
  to: string;
  label: string;
  sprint_id: string | null;
}

export type PeriodResolution =
  | { ok: true; period: ResolvedPeriod }
  | { ok: false; error: string };

export const MAX_PERIOD_DAYS = 366;
export const DEFAULT_PERIOD_TYPE: PeriodType = 'last_7_days';
const DAY_MS = 24 * 60 * 60 * 1000;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

/** Граница периода: дата без времени — начало UTC-суток; для to + сутки. */
function resolveBound(value: string, edge: 'from' | 'to'): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  if (!isDateOnly(trimmed)) return parsed;
  const dayStart = startOfUtcDay(new Date(parsed)).getTime();
  return edge === 'from' ? dayStart : dayStart + DAY_MS;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function sprintBounds(sprint: SprintPeriodRow): { from: number; to: number } | null {
  const from = resolveBound(sprint.start_date, 'from');
  const to = resolveBound(sprint.end_date, 'to');
  if (from === null || to === null || to <= from) return null;
  return { from, to };
}

function sprintLabel(sprint: SprintPeriodRow): string {
  const name =
    typeof sprint.name === 'string' && sprint.name.trim()
      ? sprint.name.trim()
      : sprint.id.slice(0, 8);
  return 'Спринт: ' + name;
}

function latestBy<T>(rows: T[], timestamp: (row: T) => number): T | null {
  let best: T | null = null;
  let bestTs = -Infinity;
  for (const row of rows) {
    const ts = timestamp(row);
    if (best === null || ts > bestTs) {
      best = row;
      bestTs = ts;
    }
  }
  return best;
}

export function parsePeriodInput(
  raw: unknown,
): { ok: true; period?: PeriodInput } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'period must be an object.' };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'type' && key !== 'from' && key !== 'to') {
      return { ok: false, error: 'period.' + key + ' is not supported.' };
    }
  }
  const type = record.type;
  if (typeof type !== 'string' || !(PERIOD_TYPES as readonly string[]).includes(type)) {
    return {
      ok: false,
      error: 'period.type must be one of: ' + PERIOD_TYPES.join(', ') + '.',
    };
  }
  if (record.from !== undefined && typeof record.from !== 'string') {
    return { ok: false, error: 'period.from must be an ISO date string.' };
  }
  if (record.to !== undefined && typeof record.to !== 'string') {
    return { ok: false, error: 'period.to must be an ISO date string.' };
  }
  if (type === 'custom') {
    if (!record.from || !record.to) {
      return { ok: false, error: 'custom period requires both from and to.' };
    }
  } else if (record.from !== undefined || record.to !== undefined) {
    return { ok: false, error: 'period.from/to are only allowed for type "custom".' };
  }
  return {
    ok: true,
    period: {
      type: type as PeriodType,
      from: record.from as string | undefined,
      to: record.to as string | undefined,
    },
  };
}

export function resolvePeriod(
  input: PeriodInput | undefined,
  now: Date,
  sprints: SprintPeriodRow[],
): PeriodResolution {
  const request = input ?? { type: DEFAULT_PERIOD_TYPE };
  const todayStart = startOfUtcDay(now).getTime();

  const finish = (
    type: PeriodType,
    fromMs: number,
    toMs: number,
    label: string,
    sprintId: string | null,
  ): PeriodResolution => {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
      return { ok: false, error: 'invalid period bounds.' };
    }
    if (toMs <= fromMs) {
      return { ok: false, error: 'period is empty: to must be after from.' };
    }
    if (toMs - fromMs > MAX_PERIOD_DAYS * DAY_MS) {
      return { ok: false, error: 'period is too long (max ' + MAX_PERIOD_DAYS + ' days).' };
    }
    return {
      ok: true,
      period: { type, from: iso(fromMs), to: iso(toMs), label, sprint_id: sprintId },
    };
  };

  switch (request.type) {
    case 'today':
      return finish('today', todayStart, todayStart + DAY_MS, 'Сегодня (UTC)', null);
    case 'last_7_days':
      return finish('last_7_days', todayStart - 6 * DAY_MS, todayStart + DAY_MS, 'Последние 7 дней (UTC)', null);
    case 'last_14_days':
      return finish('last_14_days', todayStart - 13 * DAY_MS, todayStart + DAY_MS, 'Последние 14 дней (UTC)', null);
    case 'last_30_days':
      return finish('last_30_days', todayStart - 29 * DAY_MS, todayStart + DAY_MS, 'Последние 30 дней (UTC)', null);
    case 'this_week': {
      const dayOfWeek = (now.getUTCDay() + 6) % 7; // Пн=0..Вс=6
      const monday = todayStart - dayOfWeek * DAY_MS;
      return finish('this_week', monday, monday + 7 * DAY_MS, 'Эта неделя (UTC)', null);
    }
    case 'last_week': {
      const dayOfWeek = (now.getUTCDay() + 6) % 7;
      const monday = todayStart - dayOfWeek * DAY_MS;
      return finish('last_week', monday - 7 * DAY_MS, monday, 'Прошлая неделя (UTC)', null);
    }
    case 'current_sprint': {
      const active = sprints.filter((sprint) => sprint.status === 'active');
      const sprint = latestBy(active, (row) => {
        const start = Date.parse(row.start_date);
        return Number.isFinite(start) ? start : 0;
      });
      if (!sprint) return { ok: false, error: 'no active sprint.' };
      const bounds = sprintBounds(sprint);
      if (!bounds) return { ok: false, error: 'sprint has invalid dates.' };
      return finish('current_sprint', bounds.from, bounds.to, sprintLabel(sprint), sprint.id);
    }
    case 'last_completed_sprint': {
      const completed = sprints.filter((sprint) => sprint.status === 'completed');
      const sprint = latestBy(completed, (row) => {
        const end = Date.parse(row.end_date);
        return Number.isFinite(end) ? end : 0;
      });
      if (!sprint) return { ok: false, error: 'no completed sprint.' };
      const bounds = sprintBounds(sprint);
      if (!bounds) return { ok: false, error: 'sprint has invalid dates.' };
      return finish('last_completed_sprint', bounds.from, bounds.to, sprintLabel(sprint), sprint.id);
    }
    case 'custom': {
      const from = request.from ? resolveBound(request.from, 'from') : null;
      const to = request.to ? resolveBound(request.to, 'to') : null;
      if (from === null || to === null) {
        return { ok: false, error: 'custom period requires valid from and to dates.' };
      }
      return finish('custom', from, to, 'Произвольный период (UTC)', null);
    }
    default:
      return { ok: false, error: 'unknown period type.' };
  }
}

export function resolveComparisonPeriod(
  compare: AnalyticsCompareInput,
  current: ResolvedPeriod,
  sprints: SprintPeriodRow[],
): ResolvedPeriod | null {
  if (compare === 'previous_period') {
    const from = Date.parse(current.from);
    const to = Date.parse(current.to);
    const duration = to - from;
    if (!Number.isFinite(duration) || duration <= 0) return null;
    return {
      type: 'custom',
      from: iso(from - duration),
      to: iso(from),
      label: 'Предыдущий период (UTC)',
      sprint_id: null,
    };
  }
  if (!current.sprint_id) return null;
  const reference = sprints.find((sprint) => sprint.id === current.sprint_id) ?? null;
  if (!reference) return null;
  const refStart = resolveBound(reference.start_date, 'from');
  if (refStart === null) return null;
  const candidates = sprints.filter((sprint) => {
    if (sprint.status !== 'completed' || sprint.id === reference.id) return false;
    const start = resolveBound(sprint.start_date, 'from');
    return start !== null && start < refStart;
  });
  const previous = latestBy(candidates, (row) => resolveBound(row.end_date, 'to') ?? 0);
  if (!previous) return null;
  const bounds = sprintBounds(previous);
  if (!bounds) return null;
  return {
    type: 'last_completed_sprint',
    from: iso(bounds.from),
    to: iso(bounds.to),
    label: sprintLabel(previous),
    sprint_id: previous.id,
  };
}

export type AnalyticsCompareInput = 'previous_period' | 'previous_sprint';
