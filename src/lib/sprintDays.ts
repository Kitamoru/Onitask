/**
 * Расчёт дней спринта по его датам.
 *
 * Раньше сводка для «Стола» (buildSprintsByWorkspace) считала дни по датам, а
 * SprintInfo для FlowBoard в API-роутах отдавался с захардкоженными
 * daysElapsed: 0, totalDays: 7 — счётчик всегда показывал «0/7 дней», даже
 * когда у спринта заданы даты. Теперь формула одна на все места.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface SprintDays {
  daysElapsed: number;
  totalDays: number;
}

function parseSprintDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Даты спринта приходят из Postgres как date (YYYY-MM-DD). Разбираем их
  // локально, а не через new Date('YYYY-MM-DD') (тот трактует строку как UTC
  // и в отрицательных часовых поясах сдвигает день назад).
  const match = DATE_ONLY_RE.exec(trimmed);
  if (match) {
    const parsed = new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
    );
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Дни спринта: сколько полных дней прошло с начала и сколько дней он длится
 * (включительно: 18–30 декабря = 13 дней).
 */
export function computeSprintDays(
  startDate: string | Date | null | undefined,
  endDate: string | Date | null | undefined,
  now: Date = new Date(),
): SprintDays {
  const start = parseSprintDate(startDate);
  const end = parseSprintDate(endDate);
  if (!start || !end) return { daysElapsed: 0, totalDays: 7 };

  start.setHours(0, 0, 0, 0);
  end.setHours(23, 59, 59, 999);

  const totalDays = Math.max(
    1,
    Math.ceil((end.getTime() - start.getTime()) / DAY_MS),
  );

  const today = new Date(now.getTime());
  today.setHours(0, 0, 0, 0);
  let daysElapsed = 0;
  if (today >= start) {
    daysElapsed = Math.min(
      totalDays,
      Math.ceil((today.getTime() - start.getTime()) / DAY_MS),
    );
  }

  return { daysElapsed, totalDays };
}
