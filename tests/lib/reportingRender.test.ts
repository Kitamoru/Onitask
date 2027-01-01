import { describe, it, expect } from 'vitest';
import {
  buildReportDocument,
  renderReportChat,
  buildReportXlsxPlan,
  buildReportPdfPlan,
  buildReportFilePlan,
  formatMetricValue,
  type ReportDocument,
} from '../../src/lib/server/reporting/renderReport';
import { validateReportDefinition } from '../../src/lib/server/reporting/definition';
import type { BoardAnalyticsResult } from '../../src/lib/server/reporting/loadBoardAnalytics';
import { generateAssistantFile } from '../../src/lib/server/assistant/files';
import ExcelJS from 'exceljs';

function makeAnalytics(): BoardAnalyticsResult {
  const period = {
    type: 'last_7_days' as const,
    from: '2026-12-26T00:00:00.000Z',
    to: '2027-01-02T00:00:00.000Z',
    label: 'Последние 7 дней (UTC)',
    sprint_id: null,
  };
  const previousPeriod = {
    type: 'custom' as const,
    from: '2026-12-19T00:00:00.000Z',
    to: '2026-12-26T00:00:00.000Z',
    label: 'Предыдущий период (UTC)',
    sprint_id: null,
  };
  const overdueItems = Array.from({ length: 5 }, (_, i) => ({
    id: 'o' + i,
    full_id: 'ONIT-' + (100 + i),
    title: 'Просроченная ' + (i + 1),
    column: 'in_progress',
    priority: 'high',
    assignee: 'Анна',
    deadline: '2027-01-0' + (i + 1) + 'T00:00:00.000Z',
    days_overdue: 5 - i,
  }));
  const workerRows = [
    { worker_id: 'w1', display_name: 'Анна', type: 'human', status: 'ok', active_tasks: 2, cognitive_load: 2, sp_per_day: 1.5, assigned_sp: 5, forecast_sp: 4, gap: 1, rework_rate: 0.25, completed_tasks: 3 },
    { worker_id: 'w2', display_name: 'Бот', type: 'agent', status: 'ok', active_tasks: 1, cognitive_load: 0, sp_per_day: 0.5, assigned_sp: 2, forecast_sp: 4, gap: -2, rework_rate: 0, completed_tasks: 1 },
  ];
  return {
    workspace_id: 'ws-1',
    generated_at: '2027-01-01T00:00:00.000Z',
    timezone: 'UTC',
    data_as_of: '2027-01-01T00:00:00.000Z',
    period,
    comparison_period: previousPeriod,
    metrics: {
      wip: { value: 3, unit: 'tasks' },
      overdue: { value: 5, unit: 'tasks', details: { items: overdueItems } },
      throughput_tasks: { value: 4, unit: 'tasks' },
      rework: { value: 0.25, unit: 'ratio' },
      worker_load: { value: 2, unit: 'workers', details: { rows: workerRows } },
    },
    comparison: { period: previousPeriod, metrics: { throughput_tasks: 3 } },
    groups: null,
    warnings: ['sample_warning'],
    definitions: {},
  };
}

function makeDefinition() {
  const res = validateReportDefinition({
    schema_version: 1,
    title: 'Тест',
    period: { type: 'last_7_days' },
    compare: 'previous_period',
    sections: [
      { type: 'kpi_row', metrics: ['wip', 'throughput_tasks', 'rework'] },
      {
        type: 'table',
        title: 'Просрочки',
        dataset: 'overdue_tasks',
        columns: ['full_id', 'title', 'days_overdue'],
        sort: { by: 'days_overdue', dir: 'asc' },
        limit: 3,
      },
      {
        type: 'table',
        title: 'Команда',
        dataset: 'worker_load',
        columns: ['display_name', 'assigned_sp', 'gap'],
        sort: { by: 'assigned_sp', dir: 'desc' },
        limit: 10,
      },
    ],
  });
  if (!res.ok) throw new Error(res.error);
  return res.definition;
}

function makeDoc(): ReportDocument {
  return buildReportDocument({
    definition: makeDefinition(),
    analytics: makeAnalytics(),
    title: 'Тест',
  });
}

describe('report render: document', () => {
  it('builds KPI values, tables with sorting/limits and footnotes', () => {
    const doc = makeDoc();
    expect(doc.period.from).toBe('2026-12-26T00:00:00.000Z');
    expect(doc.kpis.map((kpi) => [kpi.metric, kpi.display, kpi.previous_value])).toEqual([
      ['wip', '3', null],
      ['throughput_tasks', '4', 3],
      ['rework', '25%', null],
    ]);
    expect(doc.tables).toHaveLength(2);
    const overdue = doc.tables[0];
    expect(overdue.column_labels).toEqual(['ID', 'Название', 'Дней просрочено']);
    expect(overdue.rows.map((row) => row.full_id)).toEqual(['ONIT-104', 'ONIT-103', 'ONIT-102']);
    expect(overdue.total_rows).toBe(5);
    expect(overdue.truncated).toBe(true);
    const workload = doc.tables[1];
    expect(workload.rows.map((row) => row.display_name)).toEqual(['Анна', 'Бот']);
    expect(workload.rows[0]).toEqual({ display_name: 'Анна', assigned_sp: 5, gap: 1 });
    expect(workload.truncated).toBe(false);
    expect(doc.footnotes.map((note) => note.metric)).toEqual([
      'wip',
      'throughput_tasks',
      'rework',
      'overdue',
      'worker_load',
    ]);
    expect(doc.warnings).toContain('sample_warning');
    expect(formatMetricValue(null, 'tasks')).toBe('—');
    expect(formatMetricValue(45.5, 'percent')).toBe('45.5%');
    expect(formatMetricValue(72, 'hours')).toBe('72 ч');
    expect(formatMetricValue(7, 'sp')).toBe('7 SP');
  });
});

describe('report render: chat', () => {
  it('renders markdown with period, comparison, KPI, table preview and notes', () => {
    const doc = makeDoc();
    const text = renderReportChat(doc);
    expect(text).toContain('Тест');
    expect(text).toContain('2026-12-26 00:00 — 2027-01-02 00:00 UTC');
    expect(text).toContain('2026-12-19 00:00 — 2026-12-26 00:00 UTC');
    expect(text).toContain('- В работе: 3');
    expect(text).toContain('- Завершено задач: 4 (пред. период: 3)');
    expect(text).toContain('- Возвраты: 25%');
    expect(text).toContain('Просрочки (всего 5):');
    expect(text).toContain('ID: ONIT-104');
    expect(text).toContain('… показаны первые 3 из 5');
    expect(text).toContain('Предупреждения: sample_warning');
    expect(text).toContain('Сноска:');
  });

  it('truncates chat output to maxChars', () => {
    const text = renderReportChat(makeDoc(), 60);
    expect(text.length).toBeLessThanOrEqual(60);
    expect(text.endsWith('…')).toBe(true);
  });
});

describe('report render: xlsx', () => {
  it('builds xlsx plan accepted by the real assistant builder', async () => {
    const doc = makeDoc();
    const plan = buildReportXlsxPlan(doc);
    expect(plan.filename).toBe('Тест-2027-01-01.xlsx');
    expect(plan.sheets.map((sheet) => sheet.name)).toEqual(['Сводка', 'Просрочки', 'Команда']);
    const summary = plan.sheets[0];
    expect(summary.headers).toEqual(['Раздел', 'Значение', 'Пред. период']);
    expect(summary.rows).toContainEqual(['В работе', '3', null]);
    expect(summary.rows).toContainEqual(['Завершено задач', '4', '3']);
    expect(plan.sheets[1].headers).toEqual(['ID', 'Название', 'Дней просрочено']);
    expect(plan.sheets[1].rows[0]).toEqual(['ONIT-104', 'Просроченная 5', 1]);
    expect(plan.warnings).toEqual([]);

    const file = await generateAssistantFile('create_xlsx', {
      filename: plan.filename,
      sheets: plan.sheets,
    });
    expect(file.ok).toBe(true);
    if (!file.ok) return;
    expect(file.file.filename).toBe('Тест-2027-01-01.xlsx');
    expect(file.file.bytes[0]).toBe(0x50);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.file.bytes as unknown as ArrayBuffer);
    expect(wb.getWorksheet('Сводка')).toBeTruthy();
    expect(wb.getWorksheet('Просрочки')).toBeTruthy();
    expect(wb.getWorksheet('Команда')).toBeTruthy();
  });

  it('respects sheet/cell/text budgets and produces a valid file for large reports', async () => {
    const base = makeDoc();
    const columns = Array.from({ length: 20 }, (_, i) => 'c' + i);
    const bigTables = Array.from({ length: 5 }, (_, t) => ({
      title: 'Большая таблица ' + t,
      dataset: 'overdue_tasks' as const,
      columns,
      column_labels: columns,
      rows: Array.from({ length: 500 }, (_, r) => {
        const row: Record<string, unknown> = {};
        for (const column of columns) row[column] = 'значение ' + column + ' ' + 'x'.repeat(290);
        return row;
      }),
      total_rows: 500,
      truncated: false,
    }));
    const doc: ReportDocument = { ...base, tables: bigTables, warnings: [], footnotes: [] };
    const plan = buildReportXlsxPlan(doc);
    expect(plan.sheets).toHaveLength(5);
    expect(plan.warnings).toContain('xlsx_table_limit');
    expect(plan.warnings.some((warning) => warning.startsWith('xlsx_truncated_table:'))).toBe(true);
    let cells = 0;
    let text = 0;
    for (const sheet of plan.sheets) {
      const headers = sheet.headers ?? [];
      cells += headers.length;
      for (const header of headers) text += header.length;
      for (const row of sheet.rows) {
        cells += row.length;
        for (const cell of row) if (typeof cell === 'string') text += cell.length;
      }
    }
    expect(cells).toBeLessThanOrEqual(4900);
    expect(text).toBeLessThanOrEqual(47_000);
    const file = await generateAssistantFile('create_xlsx', {
      filename: plan.filename,
      sheets: plan.sheets,
    });
    expect(file.ok).toBe(true);
  });
});

describe('report render: pdf', () => {
  it('builds pdf plan (tables as bullets, rows capped) accepted by the real builder', async () => {
    const doc = makeDoc();
    const plan = buildReportPdfPlan(doc);
    expect(plan.filename).toBe('Тест-2027-01-01.pdf');
    expect(plan.title).toBe('Тест');
    expect(plan.sections[0].heading).toBe('Сводка');
    expect(plan.sections[0].bullets).toEqual(
      expect.arrayContaining(['В работе: 3', 'Завершено задач: 4 (пред.: 3)', 'Возвраты: 25%']),
    );
    const overdue = plan.sections.find((section) => section.heading === 'Просрочки');
    expect(overdue?.bullets).toHaveLength(4);
    expect(overdue?.bullets?.[0]).toContain('ID: ONIT-104');
    expect(overdue?.bullets?.[3]).toBe('Показаны первые 3 из 5');
    expect(plan.sections.some((section) => section.heading === 'Сноски')).toBe(true);

    const file = await generateAssistantFile('create_pdf', {
      title: plan.title,
      filename: plan.filename,
      sections: plan.sections,
    });
    expect(file.ok).toBe(true);
    if (!file.ok) return;
    expect(file.file.filename).toBe('Тест-2027-01-01.pdf');
    expect(file.file.bytes[0]).toBe(0x25);
    expect(file.file.bytes[1]).toBe(0x50);
  });

  it('keeps PDF limits (sections/bullets/lengths/text budget) on large reports', async () => {
    const base = makeDoc();
    const tables = Array.from({ length: 20 }, (_, t) => ({
      title: ('Очень длинный заголовок таблицы ' + t + ' ').padEnd(200, 'x'),
      dataset: 'overdue_tasks' as const,
      columns: ['full_id', 'title'],
      column_labels: ['ID', 'Название'],
      rows: Array.from({ length: 40 }, (_, r) => ({ full_id: 'ONIT-' + r, title: 'очень длинное название ' + 'y'.repeat(250) })),
      total_rows: 40,
      truncated: false,
    }));
    const doc: ReportDocument = {
      ...base,
      tables,
      warnings: ['warning'],
      footnotes: Array.from({ length: 10 }, (_, i) => ({ metric: 'wip' as const, text: 'Сноска ' + i + ' ' + 'z'.repeat(300) })),
    };
    const plan = buildReportPdfPlan(doc);
    expect(plan.sections.length).toBeLessThanOrEqual(20);
    for (const section of plan.sections) {
      if (section.heading) expect(section.heading.length).toBeLessThanOrEqual(200);
      expect((section.paragraphs ?? []).length).toBeLessThanOrEqual(30);
      expect((section.bullets ?? []).length).toBeLessThanOrEqual(30);
      for (const paragraph of section.paragraphs ?? []) expect(paragraph.length).toBeLessThanOrEqual(3000);
      for (const bullet of section.bullets ?? []) expect(bullet.length).toBeLessThanOrEqual(500);
    }
    let totalText = plan.title.length;
    for (const section of plan.sections) {
      totalText += (section.heading ?? '').length;
      for (const paragraph of section.paragraphs ?? []) totalText += paragraph.length;
      for (const bullet of section.bullets ?? []) totalText += bullet.length;
    }
    expect(totalText).toBeLessThanOrEqual(47_000);
    const file = await generateAssistantFile('create_pdf', {
      title: plan.title,
      filename: plan.filename,
      sections: plan.sections,
    });
    expect(file.ok).toBe(true);
  }, 20_000);
});

describe('report render: file plan factory', () => {
  it('returns the right builder tool and merges filename', () => {
    const doc = makeDoc();
    const xlsx = buildReportFilePlan('xlsx', doc);
    expect(xlsx.tool).toBe('create_xlsx');
    expect(xlsx.filename).toBe('Тест-2027-01-01.xlsx');
    const pdf = buildReportFilePlan('pdf', doc);
    expect(pdf.tool).toBe('create_pdf');
    expect(pdf.args.filename).toBe('Тест-2027-01-01.pdf');
  });
});
