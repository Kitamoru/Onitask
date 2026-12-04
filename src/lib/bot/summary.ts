// src/lib/bot/summary.ts — чистая часть команды /summary.
//
// Здесь нет ни Supabase, ни Telegram: только границы «сегодня» и формат
// сообщения. Так выборка и часовой пояс проверяются тестами без сети.
//
// Часовой пояс — фиксированный Europe/Moscow, тот же, по которому считает
// дедлайны deadline_notify_tick (миграция 090). `lib/calendar.localDateKey`
// здесь не годится: он берёт локальную зону рантайма, а на Vercel это UTC —
// событие на 00:30 МСК уехало бы в «вчера».

import { escapeHtml } from '../../../lib/bot';

export const SUMMARY_TIME_ZONE = 'Europe/Moscow';
export const SUMMARY_MAX_ITEMS = 15;
export const SUMMARY_MAX_TITLE = 80;
export const SUMMARY_MAX_LENGTH = 4096;

export interface SummaryEventInput {
  title: string;
  start_at: string;
  end_at: string;
  is_all_day: boolean;
}

export interface SummaryTaskInput {
  title: string;
  deadline: string;
  priority: string;
  /** PREFIX-N; null, если номер задачи ещё не назначен. */
  fullId: string | null;
  boardId: string;
  boardName: string;
  /** Роли пользователя в задаче (для секции «постановщик / ревьюер»). */
  roles: string[];
}

export interface SummaryInput {
  now: Date;
  events: SummaryEventInput[];
  /** Задачи, где пользователь — исполнитель. */
  assigned: SummaryTaskInput[];
  /** Задачи, где он постановщик или ревьюер, но не исполнитель. */
  others: SummaryTaskInput[];
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);

  const field = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);

  return {
    year: field('year'),
    month: field('month'),
    day: field('day'),
    // Некоторые движки отдают полночь как hour 24 при hour12:false.
    hour: field('hour') % 24,
    minute: field('minute'),
    second: field('second'),
  };
}

/** Смещение зоны относительно UTC в миллисекундах на заданный момент. */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(instant.getTime() / 1000) * 1000;
  return asUtc - truncated;
}

/** Полночь в зоне → момент UTC. Два прохода: смещение само зависит от момента. */
function zonedMidnightUtc(year: number, month: number, day: number, timeZone: string): Date {
  const naive = Date.UTC(year, month - 1, day);
  const firstPass = new Date(naive - zoneOffsetMs(new Date(naive), timeZone));
  return new Date(naive - zoneOffsetMs(firstPass, timeZone));
}

/** Границы текущих московских суток: [start, end). */
export function moscowDayBounds(now: Date): { start: Date; end: Date } {
  const p = zonedParts(now, SUMMARY_TIME_ZONE);
  const start = zonedMidnightUtc(p.year, p.month, p.day, SUMMARY_TIME_ZONE);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day) + 24 * 60 * 60 * 1000);
  const end = zonedMidnightUtc(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    SUMMARY_TIME_ZONE
  );
  return { start, end };
}

const pad = (value: number, size: number) => String(value).padStart(size, '0');

/** Ключ дня (YYYY-MM-DD) московской даты момента. */
export function moscowDateKey(iso: string): string {
  const p = zonedParts(new Date(iso), SUMMARY_TIME_ZONE);
  return `${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}`;
}

/** Время (HH:MM) момента по Москве. */
export function moscowTime(iso: string): string {
  const p = zonedParts(new Date(iso), SUMMARY_TIME_ZONE);
  return `${pad(p.hour, 2)}:${pad(p.minute, 2)}`;
}

/** Ключ дня (YYYY-MM-DD) в UTC — им размечены события «на весь день». */
export function utcDateKey(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/**
 * Попадает ли событие «на весь день» в дату `dateKey`.
 *
 * Такие события хранятся как полночь UTC (VALUE=DATE, см. calendar-sync/ical.ts),
 * поэтому сравнивать их с московскими сутками как с интервалами нельзя: вчерашнее
 * событие закончилось бы сегодня в 00:00 UTC и попало бы в сводку. DTEND у
 * all-day исключительный.
 */
export function isAllDayOnDate(event: SummaryEventInput, dateKey: string): boolean {
  const start = utcDateKey(event.start_at);
  const end = utcDateKey(event.end_at);
  if (end <= start) return start === dateKey;
  return start <= dateKey && dateKey < end;
}

function clip(text: string, max: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function priorityIcon(priority: string): string {
  if (priority === 'critical' || priority === 'high') return '🔴';
  if (priority === 'low') return '🟢';
  return '🟡';
}

function eventLine(event: SummaryEventInput): string {
  const title = escapeHtml(clip(event.title, SUMMARY_MAX_TITLE));
  if (event.is_all_day) return `• весь день — ${title}`;

  const start = moscowTime(event.start_at);
  if (moscowDateKey(event.start_at) !== moscowDateKey(event.end_at)) {
    return `• с ${start} — ${title}`;
  }
  return `• ${start}–${moscowTime(event.end_at)} — ${title}`;
}

function taskLine(task: SummaryTaskInput, withRoles: boolean): string {
  const parts: string[] = [];
  if (task.fullId) parts.push(`<b>${escapeHtml(task.fullId)}</b>`);
  parts.push(escapeHtml(clip(task.title, SUMMARY_MAX_TITLE)));
  parts.push(moscowTime(task.deadline));
  if (withRoles && task.roles.length > 0) parts.push(`(${task.roles.join(', ')})`);
  return `${priorityIcon(task.priority)} ${parts.join(' — ')}`;
}

interface BoardGroup {
  boardName: string;
  tasks: SummaryTaskInput[];
}

function groupByBoard(tasks: SummaryTaskInput[]): BoardGroup[] {
  const map = new Map<string, BoardGroup>();
  for (const task of tasks) {
    const group = map.get(task.boardId) ?? { boardName: task.boardName, tasks: [] };
    group.tasks.push(task);
    map.set(task.boardId, group);
  }

  const groups = [...map.values()];
  for (const group of groups) {
    group.tasks.sort((a, b) => a.deadline.localeCompare(b.deadline));
  }
  groups.sort((a, b) => a.boardName.localeCompare(b.boardName, 'ru'));
  return groups;
}

function tasksSection(header: string, tasks: SummaryTaskInput[], withRoles: boolean): string[] {
  const lines = [`<b>${header}</b>`];

  const shown = tasks.slice(0, SUMMARY_MAX_ITEMS);
  for (const group of groupByBoard(shown)) {
    lines.push(escapeHtml(group.boardName));
    for (const task of group.tasks) lines.push(taskLine(task, withRoles));
  }

  const hidden = tasks.length - shown.length;
  if (hidden > 0) lines.push(`…и ещё ${hidden}`);
  return lines;
}

/** «4 декабря, пятница» — заголовок сводки. */
export function moscowDayLabel(now: Date): string {
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: SUMMARY_TIME_ZONE,
    day: 'numeric',
    month: 'long',
    weekday: 'long',
  }).formatToParts(now);
  const field = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${field('day')} ${field('month')}, ${field('weekday')}`;
}

/** Собирает HTML сводки. Все пользовательские строки экранированы. */
export function formatSummary(input: SummaryInput): string {
  const lines: string[] = [];
  lines.push(`🗓 <b>Сегодня: ${escapeHtml(moscowDayLabel(input.now))}</b> · МСК`);

  // Пустые секции не печатаем: заголовок «Мои задачи» без задач — шум.
  // Отдельная строка нужна только там, где без неё непонятно, что произошло.
  if (
    input.events.length === 0 &&
    input.assigned.length === 0 &&
    input.others.length === 0
  ) {
    lines.push('');
    lines.push('Сегодня ничего не запланировано.');
    return lines.join('\n').slice(0, SUMMARY_MAX_LENGTH);
  }

  lines.push('');
  if (input.events.length === 0) {
    lines.push('События отсутствуют');
  } else {
    lines.push('📅 <b>События</b>');
    const sorted = [...input.events].sort((a, b) => a.start_at.localeCompare(b.start_at));
    const shown = sorted.slice(0, SUMMARY_MAX_ITEMS);
    for (const event of shown) lines.push(eventLine(event));
    const hidden = sorted.length - shown.length;
    if (hidden > 0) lines.push(`…и ещё ${hidden}`);
  }

  if (input.assigned.length > 0) {
    lines.push('');
    lines.push(...tasksSection('✅ Мои задачи', input.assigned, false));
  }

  if (input.others.length > 0) {
    lines.push('');
    lines.push(...tasksSection('👀 Постановщик / ревьюер', input.others, true));
  }

  return lines.join('\n').slice(0, SUMMARY_MAX_LENGTH);
}
