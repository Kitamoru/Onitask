// src/lib/server/reporting/definition.ts
// JSON-схема и строгая валидация report_definitions.definition.
// Лимиты: ≤8 секций, ≤5 таблиц, ≤20 колонок, ≤500 строк на таблицу,
// неизвестные поля/метрики/датасеты/колонки запрещены.

import { validateMetricList, type MetricId } from './catalog';
import { parsePeriodInput, type PeriodInput } from './periods';
import { parseAnalyticsFilters } from './validation';
import type { AnalyticsFilters } from './loadBoardAnalytics';

export const REPORT_SCHEMA_VERSION = 1;
export const REPORT_FORMATS = ['chat', 'xlsx', 'pdf'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];
export const REPORT_COMPARE_OPTIONS = ['previous_period', 'previous_sprint'] as const;
export type ReportCompare = (typeof REPORT_COMPARE_OPTIONS)[number];

export const REPORT_LIMITS = {
  maxTitle: 200,
  maxSectionTitle: 120,
  maxSections: 8,
  maxTableColumns: 20,
  maxTableRows: 500,
  maxTables: 5,
  defaultTableRows: 50,
} as const;

export interface ReportDatasetMeta {
  title: string;
  metric: MetricId;
  source: 'worker_load' | 'items' | 'distribution';
  columns: Record<string, string>;
}

export const REPORT_DATASETS = {
  worker_load: {
    title: 'Загрузка команды',
    metric: 'worker_load',
    source: 'worker_load',
    columns: {
      display_name: 'Участник',
      type: 'Тип',
      status: 'Статус',
      active_tasks: 'Активных задач',
      cognitive_load: 'Когнитивная нагрузка',
      sp_per_day: 'SP/день',
      assigned_sp: 'Назначено SP',
      forecast_sp: 'Прогноз SP',
      gap: 'Gap',
      rework_rate: 'Возвраты',
      completed_tasks: 'Завершено задач',
    },
  },
  overdue_tasks: {
    title: 'Просроченные задачи',
    metric: 'overdue',
    source: 'items',
    columns: {
      full_id: 'ID',
      title: 'Название',
      column: 'Колонка',
      priority: 'Приоритет',
      assignee: 'Исполнитель',
      deadline: 'Дедлайн',
      days_overdue: 'Дней просрочено',
    },
  },
  blocked_tasks: {
    title: 'Заблокированные задачи',
    metric: 'blocked',
    source: 'items',
    columns: {
      full_id: 'ID',
      title: 'Название',
      column: 'Колонка',
      priority: 'Приоритет',
      assignee: 'Исполнитель',
      reason: 'Причина',
    },
  },
  unassigned_tasks: {
    title: 'Задачи без исполнителя',
    metric: 'unassigned',
    source: 'items',
    columns: {
      full_id: 'ID',
      title: 'Название',
      column: 'Колонка',
      priority: 'Приоритет',
      deadline: 'Дедлайн',
    },
  },
  stale_tasks: {
    title: 'Задачи без движения',
    metric: 'stale',
    source: 'items',
    columns: {
      full_id: 'ID',
      title: 'Название',
      column: 'Колонка',
      assignee: 'Исполнитель',
      days_inactive: 'Дней без движения',
    },
  },
  wip_aging_tasks: {
    title: 'Залежавшиеся в работе',
    metric: 'wip_aging',
    source: 'items',
    columns: {
      full_id: 'ID',
      title: 'Название',
      column: 'Колонка',
      assignee: 'Исполнитель',
      days_inactive: 'Дней без движения',
    },
  },
  distribution: {
    title: 'Распределение',
    metric: 'distribution',
    source: 'distribution',
    columns: {
      key: 'Значение',
      label: 'Подпись',
      total: 'Всего',
      done: 'Готово',
      wip: 'В работе',
      in_review: 'На проверке',
      backlog: 'Бэклог',
      overdue: 'Просрочено',
      blocked: 'Заблокировано',
      unassigned: 'Без исполнителя',
      stale: 'Без движения',
    },
  },
} as const satisfies Record<string, ReportDatasetMeta>;

export type ReportDatasetId = keyof typeof REPORT_DATASETS;

export interface ReportKpiSection {
  type: 'kpi_row';
  metrics: MetricId[];
}

export interface ReportTableSort {
  by: string;
  dir: 'asc' | 'desc';
}

export interface ReportTableSection {
  type: 'table';
  title: string;
  dataset: ReportDatasetId;
  columns: string[];
  sort?: ReportTableSort;
  limit: number;
}

export type ReportSection = ReportKpiSection | ReportTableSection;

export interface ReportDefinition {
  schema_version: 1;
  title?: string;
  period?: PeriodInput;
  compare?: ReportCompare;
  filters?: AnalyticsFilters;
  sections: ReportSection[];
  format?: ReportFormat;
}

export type ReportDefinitionValidation =
  | { ok: true; definition: ReportDefinition }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDatasetId(value: string): value is ReportDatasetId {
  return Object.prototype.hasOwnProperty.call(REPORT_DATASETS, value);
}

export function validateReportDefinition(raw: unknown): ReportDefinitionValidation {
  if (!isRecord(raw)) return { ok: false, error: 'definition must be an object.' };
  const allowed = ['schema_version', 'title', 'period', 'compare', 'filters', 'sections', 'format'];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      return { ok: false, error: 'definition.' + key + ' is not supported.' };
    }
  }
  if (raw.schema_version !== undefined && raw.schema_version !== REPORT_SCHEMA_VERSION) {
    return { ok: false, error: 'definition.schema_version must be 1.' };
  }
  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') return { ok: false, error: 'definition.title must be a string.' };
    const trimmed = raw.title.trim();
    if (!trimmed || trimmed.length > REPORT_LIMITS.maxTitle) {
      return {
        ok: false,
        error: 'definition.title must be 1..' + REPORT_LIMITS.maxTitle + ' characters.',
      };
    }
    title = trimmed;
  }
  const periodResult = parsePeriodInput(raw.period);
  if (!periodResult.ok) return { ok: false, error: 'definition.' + periodResult.error };
  let compare: ReportCompare | undefined;
  if (raw.compare !== undefined && raw.compare !== null) {
    if (
      typeof raw.compare !== 'string' ||
      !(REPORT_COMPARE_OPTIONS as readonly string[]).includes(raw.compare)
    ) {
      return {
        ok: false,
        error: 'definition.compare must be previous_period or previous_sprint.',
      };
    }
    compare = raw.compare as ReportCompare;
  }
  const filtersResult = parseAnalyticsFilters(raw.filters);
  if (!filtersResult.ok) return { ok: false, error: 'definition.' + filtersResult.error };
  let format: ReportFormat | undefined;
  if (raw.format !== undefined) {
    if (typeof raw.format !== 'string' || !(REPORT_FORMATS as readonly string[]).includes(raw.format)) {
      return { ok: false, error: 'definition.format must be chat, xlsx or pdf.' };
    }
    format = raw.format as ReportFormat;
  }
  if (!Array.isArray(raw.sections) || raw.sections.length === 0) {
    return { ok: false, error: 'definition.sections must be a non-empty array.' };
  }
  if (raw.sections.length > REPORT_LIMITS.maxSections) {
    return {
      ok: false,
      error: 'definition.sections: max ' + REPORT_LIMITS.maxSections + ' sections.',
    };
  }
  const sections: ReportSection[] = [];
  let tableCount = 0;
  for (let index = 0; index < raw.sections.length; index += 1) {
    const sectionRaw = raw.sections[index];
    const base = 'definition.sections[' + index + ']';
    if (!isRecord(sectionRaw)) return { ok: false, error: base + ' must be an object.' };
    if (sectionRaw.type === 'kpi_row') {
      for (const key of Object.keys(sectionRaw)) {
        if (key !== 'type' && key !== 'metrics') {
          return { ok: false, error: base + '.' + key + ' is not supported.' };
        }
      }
      const metricsResult = validateMetricList(sectionRaw.metrics);
      if (!metricsResult.ok) return { ok: false, error: base + '.metrics: ' + metricsResult.error };
      sections.push({ type: 'kpi_row', metrics: metricsResult.metrics });
      continue;
    }
    if (sectionRaw.type === 'table') {
      for (const key of Object.keys(sectionRaw)) {
        if (!['type', 'title', 'dataset', 'columns', 'sort', 'limit'].includes(key)) {
          return { ok: false, error: base + '.' + key + ' is not supported.' };
        }
      }
      tableCount += 1;
      if (tableCount > REPORT_LIMITS.maxTables) {
        return {
          ok: false,
          error: 'definition.sections: max ' + REPORT_LIMITS.maxTables + ' tables.',
        };
      }
      if (typeof sectionRaw.title !== 'string') {
        return { ok: false, error: base + '.title must be a string.' };
      }
      const tableTitle = sectionRaw.title.trim();
      if (!tableTitle || tableTitle.length > REPORT_LIMITS.maxSectionTitle) {
        return {
          ok: false,
          error:
            base + '.title must be 1..' + REPORT_LIMITS.maxSectionTitle + ' characters.',
        };
      }
      const dataset = sectionRaw.dataset;
      if (typeof dataset !== 'string' || !isDatasetId(dataset)) {
        return {
          ok: false,
          error: base + '.dataset must be one of: ' + Object.keys(REPORT_DATASETS).join(', ') + '.',
        };
      }
      const allowedColumns = Object.keys(REPORT_DATASETS[dataset].columns);
      if (!Array.isArray(sectionRaw.columns) || sectionRaw.columns.length === 0) {
        return { ok: false, error: base + '.columns must be a non-empty array.' };
      }
      if (sectionRaw.columns.length > REPORT_LIMITS.maxTableColumns) {
        return {
          ok: false,
          error: base + '.columns: max ' + REPORT_LIMITS.maxTableColumns + ' columns.',
        };
      }
      const columns: string[] = [];
      for (const column of sectionRaw.columns) {
        if (typeof column !== 'string' || !allowedColumns.includes(column)) {
          return {
            ok: false,
            error:
              base + '.columns: "' + String(column) + '" is not available for dataset ' + dataset + '.',
          };
        }
        if (columns.includes(column)) {
          return { ok: false, error: base + '.columns: duplicate column "' + column + '".' };
        }
        columns.push(column);
      }
      let sort: ReportTableSort | undefined;
      if (sectionRaw.sort !== undefined && sectionRaw.sort !== null) {
        if (!isRecord(sectionRaw.sort)) {
          return { ok: false, error: base + '.sort must be an object.' };
        }
        for (const key of Object.keys(sectionRaw.sort)) {
          if (key !== 'by' && key !== 'dir') {
            return { ok: false, error: base + '.sort.' + key + ' is not supported.' };
          }
        }
        if (typeof sectionRaw.sort.by !== 'string' || !columns.includes(sectionRaw.sort.by)) {
          return { ok: false, error: base + '.sort.by must be one of the selected columns.' };
        }
        const dir = sectionRaw.sort.dir === undefined ? 'desc' : sectionRaw.sort.dir;
        if (dir !== 'asc' && dir !== 'desc') {
          return { ok: false, error: base + '.sort.dir must be asc or desc.' };
        }
        sort = { by: sectionRaw.sort.by, dir };
      }
      let limit: number = REPORT_LIMITS.defaultTableRows;
      if (sectionRaw.limit !== undefined) {
        if (
          typeof sectionRaw.limit !== 'number' ||
          !Number.isInteger(sectionRaw.limit) ||
          sectionRaw.limit < 1 ||
          sectionRaw.limit > REPORT_LIMITS.maxTableRows
        ) {
          return {
            ok: false,
            error:
              base + '.limit must be an integer between 1 and ' + REPORT_LIMITS.maxTableRows + '.',
          };
        }
        limit = sectionRaw.limit;
      }
      sections.push({ type: 'table', title: tableTitle, dataset, columns, ...(sort ? { sort } : {}), limit });
      continue;
    }
    return { ok: false, error: base + '.type must be kpi_row or table.' };
  }
  return {
    ok: true,
    definition: {
      schema_version: REPORT_SCHEMA_VERSION,
      ...(title ? { title } : {}),
      ...(periodResult.period ? { period: periodResult.period } : {}),
      ...(compare ? { compare } : {}),
      ...(filtersResult.filters ? { filters: filtersResult.filters } : {}),
      sections,
      ...(format ? { format } : {}),
    },
  };
}

export function requiredMetricsForDefinition(definition: ReportDefinition): MetricId[] {
  const metrics: MetricId[] = [];
  const add = (metric: MetricId) => {
    if (!metrics.includes(metric)) metrics.push(metric);
  };
  for (const section of definition.sections) {
    if (section.type === 'kpi_row') {
      for (const metric of section.metrics) add(metric);
    } else {
      add(REPORT_DATASETS[section.dataset].metric);
    }
  }
  return metrics;
}

export function maxTableLimitForDefinition(definition: ReportDefinition): number {
  let max = 20;
  for (const section of definition.sections) {
    if (section.type === 'table' && section.limit > max) max = section.limit;
  }
  return Math.min(REPORT_LIMITS.maxTableRows, max);
}
