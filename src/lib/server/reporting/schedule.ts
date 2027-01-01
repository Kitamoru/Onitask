// src/lib/server/reporting/schedule.ts
// Расчёт и валидация расписаний отчётов. Время доставки задаётся в IANA-
// таймзоне расписания (daily/weekly/monthly), next_run_at хранится в UTC.
// Период самого отчёта всегда считается в UTC (periods.ts).

export const SCHEDULE_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];

export const SCHEDULE_DAY_OF_WEEK_MIN = 1; // Пн
export const SCHEDULE_DAY_OF_WEEK_MAX = 7; // Вс
export const SCHEDULE_DAY_OF_MONTH_MIN = 1;
export const SCHEDULE_DAY_OF_MONTH_MAX = 31;

export interface ScheduleTimingInput {
  frequency: unknown;
  day_of_week?: unknown;
  day_of_month?: unknown;
  time_of_day: unknown;
  timezone?: unknown;
}

export interface ScheduleTiming {
  frequency: ScheduleFrequency;
  day_of_week: number | null;
  day_of_month: number | null;
  time_of_day: string;
  timezone: string;
}

export type ScheduleTimingValidation =
  | { ok: true; timing: ScheduleTiming }
  | { ok: false; error: string };

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function parseTimeOfDay(value: unknown): { hour: number; minute: number; text: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = TIME_OF_DAY_RE.exec(trimmed);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]), text: trimmed };
}

export function validateScheduleTiming(input: ScheduleTimingInput): ScheduleTimingValidation {
  if (
    typeof input.frequency !== 'string' ||
    !(SCHEDULE_FREQUENCIES as readonly string[]).includes(input.frequency)
  ) {
    return { ok: false, error: 'frequency must be daily, weekly or monthly.' };
  }
  const frequency = input.frequency as ScheduleFrequency;
  const time = parseTimeOfDay(input.time_of_day);
  if (!time) return { ok: false, error: 'time_of_day must be HH:MM (00:00..23:59).' };
  let timezone = 'UTC';
  if (input.timezone !== undefined && input.timezone !== null) {
    if (!isValidTimeZone(input.timezone)) {
      return { ok: false, error: 'timezone must be a valid IANA timezone.' };
    }
    timezone = input.timezone;
  }
  const dayOfWeekRaw = input.day_of_week;
  const dayOfMonthRaw = input.day_of_month;
  if (frequency === 'weekly') {
    if (
      typeof dayOfWeekRaw !== 'number' ||
      !Number.isInteger(dayOfWeekRaw) ||
      dayOfWeekRaw < SCHEDULE_DAY_OF_WEEK_MIN ||
      dayOfWeekRaw > SCHEDULE_DAY_OF_WEEK_MAX
    ) {
      return { ok: false, error: 'weekly frequency requires day_of_week 1..7 (1=Mon, 7=Sun).' };
    }
    if (dayOfMonthRaw !== undefined && dayOfMonthRaw !== null) {
      return { ok: false, error: 'day_of_month is not allowed for weekly frequency.' };
    }
    return {
      ok: true,
      timing: { frequency, day_of_week: dayOfWeekRaw, day_of_month: null, time_of_day: time.text, timezone },
    };
  }
  if (frequency === 'monthly') {
    if (
      typeof dayOfMonthRaw !== 'number' ||
      !Number.isInteger(dayOfMonthRaw) ||
      dayOfMonthRaw < SCHEDULE_DAY_OF_MONTH_MIN ||
      dayOfMonthRaw > SCHEDULE_DAY_OF_MONTH_MAX
    ) {
      return { ok: false, error: 'monthly frequency requires day_of_month 1..31.' };
    }
    if (dayOfWeekRaw !== undefined && dayOfWeekRaw !== null) {
      return { ok: false, error: 'day_of_week is not allowed for monthly frequency.' };
    }
    return {
      ok: true,
      timing: { frequency, day_of_week: null, day_of_month: dayOfMonthRaw, time_of_day: time.text, timezone },
    };
  }
  if (dayOfWeekRaw !== undefined && dayOfWeekRaw !== null) {
    return { ok: false, error: 'day_of_week is only allowed for weekly frequency.' };
  }
  if (dayOfMonthRaw !== undefined && dayOfMonthRaw !== null) {
    return { ok: false, error: 'day_of_month is only allowed for monthly frequency.' };
  }
  return {
    ok: true,
    timing: { frequency, day_of_week: null, day_of_month: null, time_of_day: time.text, timezone },
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  isoWeekday: number; // 1=Mon..7=Sun
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const parts = zonedFormatter(timeZone).formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  const year = map.year;
  const month = map.month;
  const day = map.day;
  // 0=Вс..6=Сб → ISO 1=Пн..7=Вс
  const isoWeekday = ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + 1;
  return {
    year,
    month,
    day,
    hour: map.hour,
    minute: map.minute,
    second: map.second,
    isoWeekday,
  };
}

function timezoneOffsetMs(utcMs: number, timeZone: string): number {
  const rounded = Math.floor(utcMs / 1000) * 1000;
  const parts = getZonedParts(rounded, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - rounded;
}

/** Локальное время в IANA-таймзоне → UTC-инстант (мс). */
function localToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const guess = target - timezoneOffsetMs(target, timeZone);
  const offset = timezoneOffsetMs(guess, timeZone);
  return target - offset;
}

function addLocalDays(
  year: number,
  month: number,
  day: number,
  days: number,
): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Ближайший момент запуска строго позже from (UTC ISO).
 * monthly с day_of_month=31 в коротком месяце прижимается к последнему дню.
 */
export function computeNextRunAt(timing: ScheduleTiming, from: Date): string {
  const nowMs = from.getTime();
  const time = parseTimeOfDay(timing.time_of_day);
  if (!time) throw new Error('invalid_time_of_day');
  const { hour, minute } = time;
  const tz = timing.timezone;
  const local = getZonedParts(nowMs, tz);

  if (timing.frequency === 'daily') {
    let candidate = localToUtcMs(local.year, local.month, local.day, hour, minute, tz);
    if (candidate <= nowMs) {
      const next = addLocalDays(local.year, local.month, local.day, 1);
      candidate = localToUtcMs(next.year, next.month, next.day, hour, minute, tz);
    }
    return new Date(candidate).toISOString();
  }

  if (timing.frequency === 'weekly') {
    const target = timing.day_of_week ?? 1;
    const diff = (target - local.isoWeekday + 7) % 7;
    let date = addLocalDays(local.year, local.month, local.day, diff);
    let candidate = localToUtcMs(date.year, date.month, date.day, hour, minute, tz);
    if (candidate <= nowMs) {
      date = addLocalDays(date.year, date.month, date.day, 7);
      candidate = localToUtcMs(date.year, date.month, date.day, hour, minute, tz);
    }
    return new Date(candidate).toISOString();
  }

  const dayOfMonth = timing.day_of_month ?? 1;
  let year = local.year;
  let month = local.month;
  let candidate = localToUtcMs(
    year,
    month,
    Math.min(dayOfMonth, daysInMonth(year, month)),
    hour,
    minute,
    tz,
  );
  if (candidate <= nowMs) {
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
    candidate = localToUtcMs(
      year,
      month,
      Math.min(dayOfMonth, daysInMonth(year, month)),
      hour,
      minute,
      tz,
    );
  }
  return new Date(candidate).toISOString();
}
