/**
 * calendarRecurrence — чистая логика регулярных событий календаря (191).
 *
 * Поддерживаемые варианты повторения:
 *   none      — не повторяется (правила нет);
 *   daily     — FREQ=DAILY (каждый день);
 *   weekly    — FREQ=WEEKLY (раз в неделю);
 *   biweekly  — FREQ=WEEKLY;INTERVAL=2 (раз в две недели).
 *
 * Вхождения материализуются на год вперёд от max(start события, now) и
 * догенерируются при открытии календаря (скользящий горизонт). Прошлые
 * вхождения не досоздаются.
 */

export type RecurrenceOption = 'none' | 'daily' | 'weekly' | 'biweekly';
export type RecurrenceRuleOption = Exclude<RecurrenceOption, 'none'>;

export const RECURRENCE_RULES: Record<RecurrenceRuleOption, string> = {
  daily: 'FREQ=DAILY',
  weekly: 'FREQ=WEEKLY',
  biweekly: 'FREQ=WEEKLY;INTERVAL=2',
};

/** Совместимый алиас для недельного правила. */
export const WEEKLY_RULE = RECURRENCE_RULES.weekly;

export const RECURRENCE_OPTIONS: RecurrenceOption[] = ['none', 'daily', 'weekly', 'biweekly'];

export const RECURRENCE_HORIZON_DAYS = 365;
/** Максимум вхождений на серию: год ежедневных = 365 (+ запас). */
export const MAX_RECURRENCE_OCCURRENCES = 370;

const DAY_MS = 24 * 60 * 60 * 1000;

export function isRecurrenceOption(value: unknown): value is RecurrenceOption {
  return value === 'none' || value === 'daily' || value === 'weekly' || value === 'biweekly';
}

export function recurrenceRuleForOption(option: RecurrenceRuleOption): string {
  return RECURRENCE_RULES[option];
}

/** RRULE из БД → вариант для UI (неизвестное правило считаем недельным). */
export function resolveRecurrenceOption(rule: string | null | undefined): RecurrenceOption {
  if (!rule || !rule.trim()) return 'none';
  const upper = rule.toUpperCase().replace(/\s+/g, '');
  if (upper.includes('FREQ=DAILY')) return 'daily';
  if (upper.includes('FREQ=WEEKLY')) {
    const interval = Number(upper.match(/INTERVAL=(\d+)/)?.[1] ?? 1);
    return Number.isFinite(interval) && interval >= 2 ? 'biweekly' : 'weekly';
  }
  return 'weekly';
}

export function recurrenceStepDays(rule: string | null | undefined): number {
  const option = resolveRecurrenceOption(rule);
  if (option === 'daily') return 1;
  if (option === 'biweekly') return 14;
  return 7;
}

export function recurrenceOptionLabel(option: RecurrenceOption): string {
  switch (option) {
    case 'daily':
      return 'Каждый день';
    case 'weekly':
      return 'Раз в неделю';
    case 'biweekly':
      return 'Раз в две недели';
    default:
      return 'Не повторяется';
  }
}

/** Конец горизонта: год от более позднего из (начало события, now). */
export function recurrenceHorizonEnd(baseStartIso: string, now: Date = new Date()): Date {
  const baseMs = Date.parse(baseStartIso);
  const anchor = Math.max(Number.isFinite(baseMs) ? baseMs : now.getTime(), now.getTime());
  return new Date(anchor + RECURRENCE_HORIZON_DAYS * DAY_MS);
}

export interface RecurringOccurrence {
  startAt: Date;
  endAt: Date;
  startIso: string;
  endIso: string;
}

/**
 * Вхождения серии с шагом из rule (1 / 7 / 14 дней): только позже notBefore
 * и не позже horizonEnd. Длительность события сохраняется.
 */
export function buildRecurringOccurrences(params: {
  startAt: string;
  endAt: string;
  rule?: string | null;
  horizonEnd: Date;
  notBefore: Date;
  limit?: number;
}): RecurringOccurrence[] {
  const baseStart = Date.parse(params.startAt);
  if (!Number.isFinite(baseStart)) return [];
  const baseEnd = Date.parse(params.endAt);
  const duration = Number.isFinite(baseEnd) && baseEnd > baseStart ? baseEnd - baseStart : 0;
  const stepMs = recurrenceStepDays(params.rule) * DAY_MS;
  const limit = Math.max(1, params.limit ?? MAX_RECURRENCE_OCCURRENCES);
  const result: RecurringOccurrence[] = [];

  for (
    let next = baseStart + stepMs;
    next <= params.horizonEnd.getTime() && result.length < limit;
    next += stepMs
  ) {
    if (next <= params.notBefore.getTime()) continue;
    const start = new Date(next);
    const end = new Date(next + duration);
    result.push({ startAt: start, endAt: end, startIso: start.toISOString(), endIso: end.toISOString() });
  }
  return result;
}

/** Обратная совместимость: еженедельные вхождения. */
export function buildWeeklyOccurrences(params: {
  startAt: string;
  endAt: string;
  horizonEnd: Date;
  notBefore: Date;
  limit?: number;
}): RecurringOccurrence[] {
  return buildRecurringOccurrences({ ...params, rule: WEEKLY_RULE });
}

export function isEventRecurring(event: {
  recurrence_rule?: string | null;
  recurrence_master_id?: string | null;
}): boolean {
  return Boolean(event.recurrence_rule || event.recurrence_master_id);
}

/** Синтетический remote_event_id вхождения (не пересекается с UID провайдера). */
export function occurrenceRemoteEventId(masterId: string, startIso: string): string {
  return `rec:${masterId}:${startIso}`;
}
