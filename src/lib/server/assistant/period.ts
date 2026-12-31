// src/lib/server/assistant/period.ts
// Разбор периода для списков задач ассистента («за эту неделю», «сегодня» и т.п.).
// Москва — фиксированный UTC+3 (без перехода на летнее время).

export const ASSISTANT_TASK_PERIODS = ['today', 'this_week', 'last_7_days'] as const;
export type AssistantTaskPeriod = (typeof ASSISTANT_TASK_PERIODS)[number];

export interface AssistantTaskPeriodBounds {
  period: AssistantTaskPeriod | null;
  since: string | null;
  until: string | null;
}

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

function mskMidnightUtcMs(year: number, month: number, day: number): number {
  return Date.UTC(year, month, day) - MSK_OFFSET_MS;
}

function parseIsoDate(raw: string): Date | null {
  const value = raw.trim();
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function resolveAssistantTaskPeriod(input: {
  period?: unknown;
  since?: unknown;
  until?: unknown;
  now?: Date;
}): { ok: true; bounds: AssistantTaskPeriodBounds } | { ok: false; message: string } {
  const periodRaw = typeof input.period === 'string' ? input.period.trim() : '';
  const sinceRaw = typeof input.since === 'string' ? input.since.trim() : '';
  const untilRaw = typeof input.until === 'string' ? input.until.trim() : '';

  if (periodRaw && (sinceRaw || untilRaw)) {
    return { ok: false, message: 'Укажите либо period, либо since/until — не одновременно.' };
  }

  if (periodRaw) {
    if (!(ASSISTANT_TASK_PERIODS as readonly string[]).includes(periodRaw)) {
      return {
        ok: false,
        message: 'period должен быть одним из: ' + ASSISTANT_TASK_PERIODS.join(', ') + '.',
      };
    }
    const period = periodRaw as AssistantTaskPeriod;
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    if (period === 'last_7_days') {
      return {
        ok: true,
        bounds: {
          period,
          since: new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString(),
          until: now.toISOString(),
        },
      };
    }
    const msk = new Date(nowMs + MSK_OFFSET_MS);
    const year = msk.getUTCFullYear();
    const month = msk.getUTCMonth();
    const day = msk.getUTCDate();
    let startDay = day;
    if (period === 'this_week') {
      const weekday = msk.getUTCDay(); // 0=вс, 1=пн
      startDay = day - ((weekday + 6) % 7);
    }
    return {
      ok: true,
      bounds: {
        period,
        since: new Date(mskMidnightUtcMs(year, month, startDay)).toISOString(),
        until: now.toISOString(),
      },
    };
  }

  let since: Date | null = null;
  let until: Date | null = null;
  if (sinceRaw) {
    since = parseIsoDate(sinceRaw);
    if (!since) return { ok: false, message: 'since должен быть корректной ISO-датой.' };
  }
  if (untilRaw) {
    until = parseIsoDate(untilRaw);
    if (!until) return { ok: false, message: 'until должен быть корректной ISO-датой.' };
  }
  if (since && until && since.getTime() > until.getTime()) {
    return { ok: false, message: 'since не может быть позже until.' };
  }
  return {
    ok: true,
    bounds: {
      period: null,
      since: since ? since.toISOString() : null,
      until: until ? until.toISOString() : null,
    },
  };
}
