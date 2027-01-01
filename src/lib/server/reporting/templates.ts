// src/lib/server/reporting/templates.ts
// Встроенные шаблоны отчётов (код, не БД). Каждый шаблон проходит ту же
// валидацию definition, что и пользовательский отчёт.

import { validateReportDefinition, type ReportDefinition } from './definition';

export interface BuiltinReportTemplate {
  id: string;
  name: string;
  description: string;
  definition: ReportDefinition;
}

function defineTemplate(
  id: string,
  name: string,
  description: string,
  definition: unknown,
): BuiltinReportTemplate {
  const result = validateReportDefinition(definition);
  if (!result.ok) {
    throw new Error('Built-in report template "' + id + '" is invalid: ' + result.error);
  }
  return { id, name, description, definition: result.definition };
}

export const BUILTIN_REPORT_TEMPLATES: BuiltinReportTemplate[] = [
  defineTemplate(
    'weekly_digest',
    'Недельный дайджест',
    'Ключевые метрики за 7 дней, загрузка команды и просрочки (со сравнением с прошлой неделей).',
    {
      schema_version: 1,
      title: 'Недельный дайджест',
      period: { type: 'last_7_days' },
      compare: 'previous_period',
      format: 'xlsx',
      sections: [
        { type: 'kpi_row', metrics: ['wip', 'in_review', 'overdue', 'blocked', 'throughput_tasks', 'rework'] },
        {
          type: 'table',
          title: 'Загрузка команды',
          dataset: 'worker_load',
          columns: ['display_name', 'active_tasks', 'assigned_sp', 'forecast_sp', 'gap', 'rework_rate'],
          sort: { by: 'assigned_sp', dir: 'desc' },
          limit: 20,
        },
        {
          type: 'table',
          title: 'Просроченные задачи',
          dataset: 'overdue_tasks',
          columns: ['full_id', 'title', 'assignee', 'deadline', 'days_overdue'],
          sort: { by: 'days_overdue', dir: 'desc' },
          limit: 30,
        },
      ],
    },
  ),
  defineTemplate(
    'sprint_summary',
    'Итоги спринта',
    'Прогресс и прогноз текущего спринта, завершённые задачи/SP, возвраты, просрочки и блокеры.',
    {
      schema_version: 1,
      title: 'Итоги спринта',
      period: { type: 'current_sprint' },
      compare: 'previous_sprint',
      format: 'pdf',
      sections: [
        {
          type: 'kpi_row',
          metrics: ['sprint_progress', 'sprint_forecast', 'throughput_tasks', 'throughput_sp', 'rework', 'overdue'],
        },
        {
          type: 'table',
          title: 'Загрузка команды',
          dataset: 'worker_load',
          columns: ['display_name', 'assigned_sp', 'forecast_sp', 'gap'],
          sort: { by: 'gap', dir: 'desc' },
          limit: 20,
        },
        {
          type: 'table',
          title: 'Просроченные задачи',
          dataset: 'overdue_tasks',
          columns: ['full_id', 'title', 'assignee', 'deadline', 'days_overdue'],
          sort: { by: 'days_overdue', dir: 'desc' },
          limit: 20,
        },
        {
          type: 'table',
          title: 'Блокеры',
          dataset: 'blocked_tasks',
          columns: ['full_id', 'title', 'assignee', 'reason'],
          limit: 20,
        },
      ],
    },
  ),
  defineTemplate(
    'workload',
    'Загрузка команды',
    'Назначенные и прогнозные SP, gap, когнитивная нагрузка и возвраты по активным участникам.',
    {
      schema_version: 1,
      title: 'Загрузка команды',
      period: { type: 'last_7_days' },
      format: 'xlsx',
      sections: [
        { type: 'kpi_row', metrics: ['wip', 'in_review', 'rework', 'throughput_tasks', 'worker_load'] },
        {
          type: 'table',
          title: 'Нагрузка участников',
          dataset: 'worker_load',
          columns: [
            'display_name',
            'type',
            'active_tasks',
            'cognitive_load',
            'sp_per_day',
            'assigned_sp',
            'forecast_sp',
            'gap',
            'rework_rate',
            'completed_tasks',
          ],
          sort: { by: 'assigned_sp', dir: 'desc' },
          limit: 50,
        },
      ],
    },
  ),
  defineTemplate(
    'overdue_blockers',
    'Просрочки и блокеры',
    'Просроченные, заблокированные и залежавшиеся задачи с ответственными.',
    {
      schema_version: 1,
      title: 'Просрочки и блокеры',
      period: { type: 'last_7_days' },
      format: 'pdf',
      sections: [
        { type: 'kpi_row', metrics: ['overdue', 'blocked', 'stale', 'wip_aging', 'unassigned'] },
        {
          type: 'table',
          title: 'Просроченные задачи',
          dataset: 'overdue_tasks',
          columns: ['full_id', 'title', 'assignee', 'deadline', 'days_overdue'],
          sort: { by: 'days_overdue', dir: 'desc' },
          limit: 30,
        },
        {
          type: 'table',
          title: 'Заблокированные задачи',
          dataset: 'blocked_tasks',
          columns: ['full_id', 'title', 'column', 'assignee', 'reason'],
          limit: 30,
        },
      ],
    },
  ),
  defineTemplate(
    'executive_summary',
    'Кратко для стейкхолдера',
    '5–7 ключевых KPI за 30 дней со сравнением и краткой нагрузкой команды.',
    {
      schema_version: 1,
      title: 'Кратко для стейкхолдера',
      period: { type: 'last_30_days' },
      compare: 'previous_period',
      format: 'chat',
      sections: [
        {
          type: 'kpi_row',
          metrics: ['throughput_tasks', 'throughput_sp', 'cycle_time', 'lead_time', 'wip', 'overdue', 'blocked', 'sprint_progress'],
        },
        {
          type: 'table',
          title: 'Нагрузка команды',
          dataset: 'worker_load',
          columns: ['display_name', 'assigned_sp', 'gap'],
          sort: { by: 'assigned_sp', dir: 'desc' },
          limit: 10,
        },
      ],
    },
  ),
];

export function getBuiltinTemplate(id: string): BuiltinReportTemplate | null {
  return BUILTIN_REPORT_TEMPLATES.find((template) => template.id === id) ?? null;
}

export function listBuiltinTemplates(): Array<{
  id: string;
  name: string;
  description: string;
  definition: ReportDefinition;
}> {
  return BUILTIN_REPORT_TEMPLATES.map((template) => ({
    id: template.id,
    name: template.name,
    description: template.description,
    definition: template.definition,
  }));
}
