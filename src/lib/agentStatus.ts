/**
 * Статус («здоровье») AI-агента: чистая функция без БД и сети.
 *
 * Используется серверным buildFlowMetrics для interpretation_hint и UI
 * (форматирование окна метрик). Пороги заданы в задачах в день и не зависят
 * от длины окна; окно берётся из velocity_window_days доски (fallback 14).
 */

export const AGENT_DEFAULT_WINDOW_DAYS = 14;
export const AGENT_THROUGHPUT_STABLE = 1.5;
export const AGENT_THROUGHPUT_LOW = 0.5;
export const AGENT_REWORK_ATTENTION = 0.15;
/** Минимум завершённых задач, чтобы судить о доле возвратов. */
export const AGENT_REWORK_MIN_SAMPLE = 3;

export type AgentStatusCode =
  | 'no_tasks'
  | 'stopped'
  | 'attention'
  | 'stable'
  | 'low_activity'
  | 'normal';

export interface AgentStatusInput {
  /** Завершено задач агентом за окно windowDays. */
  completedTasks: number;
  /** Длина окна метрик в днях (velocity_window_days доски). */
  windowDays: number;
  /** Задач в день за окно (completedTasks / windowDays). */
  throughput: number;
  /** Уникальные задачи, возвращённые review → in_progress за окно. */
  reworkCount: number;
  /** reworkCount / completedTasks (0..1+); 0, если завершённых нет. */
  reworkRate: number;
  /** Активные задачи с needs_human, назначенные агенту. */
  pendingEscalations: number;
  /** Все незавершённые задачи, назначенные агенту. */
  activeTasks: number;
}

export interface AgentStatusResult {
  code: AgentStatusCode;
  hint: string;
}

export function resolveAgentWindowDays(value?: number | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return AGENT_DEFAULT_WINDOW_DAYS;
  }
  return Math.max(1, Math.round(value));
}

/** «1 день», «2 дня», «5 дней», «11 дней», «21 день». */
export function formatDaysRu(days: number): string {
  const n = resolveAgentWindowDays(days);
  const mod100 = n % 100;
  const mod10 = n % 10;
  const word =
    mod100 >= 11 && mod100 <= 14
      ? 'дней'
      : mod10 === 1
        ? 'день'
        : mod10 >= 2 && mod10 <= 4
          ? 'дня'
          : 'дней';
  return `${n} ${word}`;
}

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function reworkPercent(rate: number): number {
  return Math.round((Number.isFinite(rate) ? Math.max(0, rate) : 0) * 100);
}

export function deriveAgentStatus(input: AgentStatusInput): AgentStatusResult {
  const windowDays = resolveAgentWindowDays(input.windowDays);
  const completedTasks = nonNegativeInt(input.completedTasks);
  const reworkCount = nonNegativeInt(input.reworkCount);
  const pendingEscalations = nonNegativeInt(input.pendingEscalations);
  const activeTasks = nonNegativeInt(input.activeTasks);
  const throughput = Number.isFinite(input.throughput) ? input.throughput : 0;
  const reworkRate = Number.isFinite(input.reworkRate) ? input.reworkRate : 0;

  const hasReworkAttention =
    completedTasks >= AGENT_REWORK_MIN_SAMPLE && reworkRate > AGENT_REWORK_ATTENTION;
  const percent = reworkPercent(reworkRate);

  // 1. Нет ни активных задач, ни завершений за окно, ни эскалаций.
  if (activeTasks === 0 && completedTasks === 0 && pendingEscalations === 0) {
    return { code: 'no_tasks', hint: 'Нет задач в работе' };
  }

  // 2. Агент остановился: низкая активность + есть что разблокировать.
  if (pendingEscalations > 0 && throughput < AGENT_THROUGHPUT_LOW) {
    return {
      code: 'stopped',
      hint: `Агент остановился: есть эскалации (${pendingEscalations}). Разблокируй задачи`,
    };
  }

  // 3. Нужны решения: эскалации и/или много возвратов (только по фактическим причинам).
  if (pendingEscalations > 0 || hasReworkAttention) {
    if (pendingEscalations > 0 && hasReworkAttention) {
      return {
        code: 'attention',
        hint: `Агенту нужны решения: эскалаций — ${pendingEscalations}; много возвратов с ревью — ${percent}% (${reworkCount} из ${completedTasks})`,
      };
    }
    if (pendingEscalations > 0) {
      return {
        code: 'attention',
        hint: `Агенту нужны решения: эскалаций — ${pendingEscalations}`,
      };
    }
    return {
      code: 'attention',
      hint: `Много возвратов с ревью: ${percent}% (${reworkCount} из ${completedTasks})`,
    };
  }

  // 4. Стабильная работа: высокая активность, возвраты в норме, эскалаций нет.
  if (
    throughput >= AGENT_THROUGHPUT_STABLE &&
    reworkRate <= AGENT_REWORK_ATTENTION &&
    pendingEscalations === 0
  ) {
    return { code: 'stable', hint: 'Агент работает стабильно' };
  }

  // 5. Низкая активность без эскалаций/возвратов — сигнал, но не «есть вопросы».
  if (throughput < AGENT_THROUGHPUT_LOW) {
    if (completedTasks === 0 && activeTasks > 0) {
      return {
        code: 'low_activity',
        hint: `Есть активные задачи, но за ${formatDaysRu(windowDays)} нет завершённых — проверь, не застряли ли`,
      };
    }
    return {
      code: 'low_activity',
      hint: `Мало завершённых задач: ${completedTasks} за ${formatDaysRu(windowDays)} (${throughput.toFixed(1)}/день)`,
    };
  }

  // 6. Обычный рабочий режим (0.5 <= throughput < 1.5 без проблем).
  return { code: 'normal', hint: 'Агент работает в обычном режиме' };
}
