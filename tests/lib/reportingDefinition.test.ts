import { describe, it, expect } from 'vitest';
import {
  REPORT_DATASETS,
  REPORT_LIMITS,
  maxTableLimitForDefinition,
  requiredMetricsForDefinition,
  validateReportDefinition,
} from '../../src/lib/server/reporting/definition';
import {
  BUILTIN_REPORT_TEMPLATES,
  getBuiltinTemplate,
  listBuiltinTemplates,
} from '../../src/lib/server/reporting/templates';

const MINIMAL = {
  schema_version: 1,
  sections: [{ type: 'kpi_row', metrics: ['wip'] }],
};

describe('report definition: built-in templates', () => {
  it('exposes five valid built-in templates with required metadata', () => {
    const ids = BUILTIN_REPORT_TEMPLATES.map((template) => template.id);
    expect(ids).toEqual([
      'weekly_digest',
      'sprint_summary',
      'workload',
      'overdue_blockers',
      'executive_summary',
    ]);
    expect(listBuiltinTemplates()).toHaveLength(5);
    for (const template of BUILTIN_REPORT_TEMPLATES) {
      expect(template.name.length).toBeGreaterThan(0);
      expect(template.description.length).toBeGreaterThan(0);
      const required = requiredMetricsForDefinition(template.definition);
      expect(required.length, template.id).toBeGreaterThan(0);
      for (const section of template.definition.sections) {
        if (section.type === 'table') {
          expect(Object.keys(REPORT_DATASETS)).toContain(section.dataset);
        }
      }
    }
    expect(getBuiltinTemplate('workload')?.name).toBe('Загрузка команды');
    expect(getBuiltinTemplate('missing')).toBeNull();
  });

  it('includes dataset metrics in required metrics and computes max table limit', () => {
    const validated = validateReportDefinition({
      schema_version: 1,
      sections: [
        { type: 'kpi_row', metrics: ['wip', 'wip'] },
        { type: 'table', title: 'Просрочки', dataset: 'overdue_tasks', columns: ['full_id'], limit: 120 },
        { type: 'table', title: 'Команда', dataset: 'worker_load', columns: ['display_name'] },
      ],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(requiredMetricsForDefinition(validated.definition)).toEqual(['wip', 'overdue', 'worker_load']);
    expect(maxTableLimitForDefinition(validated.definition)).toBe(120);
    const kpiOnly = validateReportDefinition(MINIMAL);
    expect(kpiOnly.ok && maxTableLimitForDefinition(kpiOnly.definition)).toBe(20);
  });
});

describe('report definition: validation', () => {
  it('normalizes a minimal definition with defaults', () => {
    const res = validateReportDefinition(MINIMAL);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.definition).toEqual({
      schema_version: 1,
      sections: [{ type: 'kpi_row', metrics: ['wip'] }],
    });
    const table = validateReportDefinition({
      schema_version: 1,
      title: '  Отчёт  ',
      period: { type: 'last_7_days' },
      compare: 'previous_period',
      filters: { assignee_ids: ['w1'], include_inbox: true },
      format: 'xlsx',
      sections: [
        {
          type: 'table',
          title: '  Команда ',
          dataset: 'worker_load',
          columns: ['display_name', 'assigned_sp'],
          sort: { by: 'assigned_sp', dir: 'asc' },
        },
      ],
    });
    expect(table.ok).toBe(true);
    if (table.ok) {
      expect(table.definition.title).toBe('Отчёт');
      expect(table.definition.compare).toBe('previous_period');
      expect(table.definition.format).toBe('xlsx');
      expect(table.definition.filters).toEqual({ assignee_ids: ['w1'], include_inbox: true });
      expect(table.definition.sections[0]).toMatchObject({
        type: 'table',
        title: 'Команда',
        limit: REPORT_LIMITS.defaultTableRows,
        sort: { by: 'assigned_sp', dir: 'asc' },
      });
    }
  });

  it('rejects malformed top-level fields', () => {
    expect(validateReportDefinition(null).ok).toBe(false);
    expect(validateReportDefinition([]).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, extra: 1 }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, schema_version: 2 }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, title: '' }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, title: 'x'.repeat(201) }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, period: { type: 'custom', from: '2027-01-01' } }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, compare: 'previous_year' }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, filters: { bad: true } }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, format: 'pptx' }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, sections: [] }).ok).toBe(false);
    expect(validateReportDefinition({ ...MINIMAL, sections: 'wip' }).ok).toBe(false);
  });

  it('rejects malformed sections', () => {
    expect(validateReportDefinition({ schema_version: 1, sections: [{ type: 'nope' }] }).ok).toBe(false);
    expect(validateReportDefinition({ schema_version: 1, sections: [{ type: 'kpi_row', metrics: [] }] }).ok).toBe(false);
    expect(validateReportDefinition({ schema_version: 1, sections: [{ type: 'kpi_row', metrics: ['nope'] }] }).ok).toBe(false);
    expect(validateReportDefinition({ schema_version: 1, sections: [{ type: 'kpi_row', metrics: ['wip'], extra: 1 }] }).ok).toBe(false);
    const nine = Array.from({ length: 9 }, () => ({ type: 'kpi_row', metrics: ['wip'] }));
    expect(validateReportDefinition({ schema_version: 1, sections: nine }).ok).toBe(false);

    const table = (overrides: Record<string, unknown>) => ({
      schema_version: 1,
      sections: [{ type: 'table', title: 'Таблица', dataset: 'overdue_tasks', columns: ['full_id'], ...overrides }],
    });
    expect(validateReportDefinition(table({ extra: 1 })).ok).toBe(false);
    expect(validateReportDefinition(table({ title: '' })).ok).toBe(false);
    expect(validateReportDefinition(table({ title: 'x'.repeat(121) })).ok).toBe(false);
    expect(validateReportDefinition(table({ dataset: 'unknown' })).ok).toBe(false);
    expect(validateReportDefinition(table({ columns: [] })).ok).toBe(false);
    expect(validateReportDefinition(table({ columns: Array.from({ length: 21 }, (_, i) => 'c' + i) })).ok).toBe(false);
    expect(validateReportDefinition(table({ columns: ['full_id', 'unknown'] })).ok).toBe(false);
    expect(validateReportDefinition(table({ columns: ['full_id', 'full_id'] })).ok).toBe(false);
    expect(validateReportDefinition(table({ sort: { by: 'title', dir: 'asc' } })).ok).toBe(false);
    expect(validateReportDefinition(table({ sort: { by: 'full_id', dir: 'up' } })).ok).toBe(false);
    expect(validateReportDefinition(table({ sort: { by: 'full_id', dir: 'asc', extra: 1 } })).ok).toBe(false);
    expect(validateReportDefinition(table({ limit: 0 })).ok).toBe(false);
    expect(validateReportDefinition(table({ limit: 501 })).ok).toBe(false);
    expect(validateReportDefinition(table({ limit: 1.5 })).ok).toBe(false);

    const sixTables = Array.from({ length: 6 }, (_, i) => ({
      type: 'table',
      title: 'T' + i,
      dataset: 'overdue_tasks',
      columns: ['full_id'],
    }));
    expect(validateReportDefinition({ schema_version: 1, sections: sixTables }).ok).toBe(false);
  });

  it('rejects columns that are unavailable for the chosen dataset', () => {
    const res = validateReportDefinition({
      schema_version: 1,
      sections: [
        { type: 'table', title: 'Команда', dataset: 'worker_load', columns: ['days_overdue'] },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('days_overdue');
  });
});
