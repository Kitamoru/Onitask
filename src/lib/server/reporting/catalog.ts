// src/lib/server/reporting/catalog.ts
// Каталог метрик отчётов: единый источник имён, единиц измерения и формул.
// Модель получает только эти id; произвольные метрики/формулы запрещены.

export const METRIC_IDS = [
  'wip',
  'in_review',
  'backlog',
  'overdue',
  'blocked',
  'unassigned',
  'stale',
  'wip_aging',
  'throughput_tasks',
  'throughput_sp',
  'cycle_time',
  'lead_time',
  'rework',
  'sprint_progress',
  'sprint_forecast',
  'worker_load',
  'backlog_health',
  'distribution',
] as const;

export type MetricId = (typeof METRIC_IDS)[number];

export type MetricUnit =
  | 'tasks'
  | 'sp'
  | 'hours'
  | 'ratio'
  | 'percent'
  | 'workers'
  | 'groups';

export interface MetricCatalogEntry {
  id: MetricId;
  title: string;
  unit: MetricUnit;
  description: string;
  /** Метрика зависит от периода [from, to) и имеет сравнение с прошлым периодом. */
  periodBased?: boolean;
  /** Значение требует включённых story points на доске. */
  requiresStoryPoints?: boolean;
}

export const METRIC_CATALOG: Record<MetricId, MetricCatalogEntry> = {
  wip: {
    id: 'wip',
    title: 'В работе',
    unit: 'tasks',
    description: 'Задачи в колонке in_progress (без inbox и подзадач по умолчанию).',
  },
  in_review: {
    id: 'in_review',
    title: 'На проверке',
    unit: 'tasks',
    description: 'Задачи в колонке review (без inbox и подзадач по умолчанию).',
  },
  backlog: {
    id: 'backlog',
    title: 'В бэклоге',
    unit: 'tasks',
    description: 'Задачи в колонке backlog (без inbox и подзадач по умолчанию).',
  },
  overdue: {
    id: 'overdue',
    title: 'Просроченные',
    unit: 'tasks',
    description: 'Незавершённые задачи с deadline раньше текущего момента (UTC).',
  },
  blocked: {
    id: 'blocked',
    title: 'Заблокированные',
    unit: 'tasks',
    description: 'Задачи с is_blocked=true или присутствующие в представлении orphan_blockers.',
  },
  unassigned: {
    id: 'unassigned',
    title: 'Без исполнителя',
    unit: 'tasks',
    description: 'Незавершённые задачи с assigned_to IS NULL.',
  },
  stale: {
    id: 'stale',
    title: 'Без движения',
    unit: 'tasks',
    description: 'Незавершённые задачи без движения в колонке дольше 3 дней (now − moved_to_column_at).',
  },
  wip_aging: {
    id: 'wip_aging',
    title: 'Залежавшиеся в работе',
    unit: 'tasks',
    description: 'Задачи в in_progress без движения дольше 5 дней.',
  },
  throughput_tasks: {
    id: 'throughput_tasks',
    title: 'Завершено задач',
    unit: 'tasks',
    periodBased: true,
    description: 'Уникальные задачи с переходом в done в периоде [from, to) по task_column_history.',
  },
  throughput_sp: {
    id: 'throughput_sp',
    title: 'Завершено SP',
    unit: 'sp',
    periodBased: true,
    requiresStoryPoints: true,
    description: 'Сумма story_points задач, завершённых в периоде (только при включённых SP).',
  },
  cycle_time: {
    id: 'cycle_time',
    title: 'Cycle time',
    unit: 'hours',
    periodBased: true,
    description: 'Время от первого перехода в in_progress до завершения в done (часы): среднее в value, медиана в details.',
  },
  lead_time: {
    id: 'lead_time',
    title: 'Lead time',
    unit: 'hours',
    periodBased: true,
    description: 'Время от created_at до завершения в done (часы): среднее в value, медиана в details.',
  },
  rework: {
    id: 'rework',
    title: 'Возвраты',
    unit: 'ratio',
    periodBased: true,
    description: 'Доля возвратов: уникальные задачи с переходом review→in_progress в периоде / завершённые в периоде (clamp ≤ 1).',
  },
  sprint_progress: {
    id: 'sprint_progress',
    title: 'Прогресс спринта',
    unit: 'percent',
    requiresStoryPoints: true,
    description: 'doneSP / plannedSP задач спринта × 100; capacity и дни — в details.',
  },
  sprint_forecast: {
    id: 'sprint_forecast',
    title: 'Прогноз спринта',
    unit: 'sp',
    requiresStoryPoints: true,
    description: 'Суммарный sp_per_day активных участников × оставшиеся дни активного спринта.',
  },
  worker_load: {
    id: 'worker_load',
    title: 'Нагрузка участников',
    unit: 'workers',
    description: 'По активным участникам: cognitive_load, активные задачи, assignedSP/forecastSP/gap, rework_rate, sp_per_day.',
  },
  backlog_health: {
    id: 'backlog_health',
    title: 'Здоровье бэклога',
    unit: 'tasks',
    description: 'Среди задач backlog: unassigned, без оценки SP (если SP включены), stale (>3 дней), overdue, blocked.',
  },
  distribution: {
    id: 'distribution',
    title: 'Распределение',
    unit: 'groups',
    description: 'Разбивка задач по измерению group_by (column|priority|assignee|tag|sprint), строк не больше limit.',
  },
};

export const GROUP_BY_OPTIONS = ['assignee', 'column', 'priority', 'tag', 'sprint'] as const;
export type GroupBy = (typeof GROUP_BY_OPTIONS)[number];

export const PERIOD_METRIC_IDS: MetricId[] = [
  'throughput_tasks',
  'throughput_sp',
  'cycle_time',
  'lead_time',
  'rework',
];

export function isMetricId(value: unknown): value is MetricId {
  return typeof value === 'string' && (METRIC_IDS as readonly string[]).includes(value);
}

export function validateMetricList(
  value: unknown,
): { ok: true; metrics: MetricId[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, error: 'metrics must be a non-empty array.' };
  }
  if (value.length > METRIC_IDS.length) {
    return { ok: false, error: 'too many metrics (max ' + METRIC_IDS.length + ').' };
  }
  const metrics: MetricId[] = [];
  for (const raw of value) {
    if (!isMetricId(raw)) {
      return {
        ok: false,
        error: 'unknown metric "' + String(raw) + '". Allowed: ' + METRIC_IDS.join(', ') + '.',
      };
    }
    if (!metrics.includes(raw)) metrics.push(raw);
  }
  return { ok: true, metrics };
}

export function isGroupBy(value: unknown): value is GroupBy {
  return typeof value === 'string' && (GROUP_BY_OPTIONS as readonly string[]).includes(value);
}
