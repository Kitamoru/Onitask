// src/lib/server/reporting/renderReport.ts
// ReportDocument → chat (markdown/plain) → xlsx/pdf args для существующих
// билдеров ассистента (renderXlsxWithLib/renderPdfWithLib через files.ts).
// Никаких новых библиотек: таблицы PDF рендерятся текстовыми пунктами,
// xlsx ограничен лимитами билдера (5 листов, 500 строк, 20 колонок, 5000 ячеек).

import {
  METRIC_CATALOG,
  type MetricId,
  type MetricUnit,
} from './catalog';
import {
  REPORT_DATASETS,
  type ReportDatasetId,
  type ReportDefinition,
  type ReportTableSection,
} from './definition';
import type { ResolvedPeriod } from './periods';
import type { BoardAnalyticsResult } from './loadBoardAnalytics';

export interface ReportKpiDocument {
  metric: MetricId;
  title: string;
  value: number | null;
  unit: MetricUnit;
  display: string;
  previous_value: number | null;
}

export interface ReportTableDocument {
  title: string;
  dataset: ReportDatasetId;
  columns: string[];
  column_labels: string[];
  rows: Array<Record<string, unknown>>;
  total_rows: number;
  truncated: boolean;
}

export interface ReportDocument {
  title: string;
  period: ResolvedPeriod;
  comparison_period: ResolvedPeriod | null;
  generated_at: string;
  timezone: 'UTC';
  kpis: ReportKpiDocument[];
  tables: ReportTableDocument[];
  warnings: string[];
  footnotes: Array<{ metric: MetricId; text: string }>;
}

export interface ReportXlsxPlan {
  filename: string;
  sheets: Array<{
    name: string;
    headers?: string[];
    rows: Array<Array<string | number | boolean | null>>;
  }>;
  warnings: string[];
}

export interface ReportPdfPlan {
  title: string;
  filename: string;
  sections: Array<{ heading?: string; paragraphs?: string[]; bullets?: string[] }>;
  warnings: string[];
}

const XLSX_MAX_SHEETS = 5;
const XLSX_MAX_ROWS_PER_SHEET = 500;
const XLSX_MAX_CELLS = 4900; // запас к лимиту билдера 5000 (заголовки/сводка)
const XLSX_MAX_TEXT = 47_000; // запас к лимиту 50000 символов
const XLSX_MAX_CELL_CHARS = 300;
const PDF_MAX_SECTIONS = 20;
const PDF_MAX_BULLETS = 30;
const PDF_MAX_TABLE_ROWS = 30;
const PDF_MAX_CHARS = 47_000;

export function formatMetricValue(value: number | null, unit: MetricUnit): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (unit === 'ratio') return Math.round(value * 100) + '%';
  if (unit === 'percent') return String(value) + '%';
  if (unit === 'hours') return String(value) + ' ч';
  if (unit === 'sp') return String(value) + ' SP';
  return String(value);
}

function formatCellText(value: unknown, maxChars: number): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
  if (typeof value === 'boolean') return value ? 'да' : 'нет';
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return '—';
  return text.length > maxChars ? text.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…' : text;
}

function xlsxCell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim();
  if (!text) return null;
  return text.length > XLSX_MAX_CELL_CHARS
    ? text.slice(0, XLSX_MAX_CELL_CHARS - 1) + '…'
    : text;
}

function xlsxCellTextLength(cell: string | number | boolean | null): number {
  return typeof cell === 'string' ? cell.length : 0;
}

function isoDate(value: string): string {
  return value.slice(0, 10);
}

function periodRangeText(period: ResolvedPeriod): string {
  return isoDate(period.from) + ' — ' + isoDate(period.to) + ' (' + period.label + ')';
}

function periodRangeTextUtc(period: ResolvedPeriod): string {
  return (
    period.from.slice(0, 16).replace('T', ' ') +
    ' — ' +
    period.to.slice(0, 16).replace('T', ' ') +
    ' UTC'
  );
}

function safeFileBase(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleaned || 'report';
  return base.length > 60 ? base.slice(0, 60).trim() : base;
}

function sortTableRows(
  rows: Array<Record<string, unknown>>,
  sort: ReportTableSection['sort'],
): Array<Record<string, unknown>> {
  if (!sort) return rows;
  const direction = sort.dir === 'asc' ? 1 : -1;
  const valueOf = (row: Record<string, unknown>): number | string | null => {
    const value = row[sort.by];
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return String(value).toLowerCase();
  };
  return [...rows].sort((a, b) => {
    const av = valueOf(a);
    const bv = valueOf(b);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * direction;
    return String(av).localeCompare(String(bv)) * direction;
  });
}

function datasetRows(analytics: BoardAnalyticsResult, dataset: ReportDatasetId): Array<Record<string, unknown>> {
  const meta = REPORT_DATASETS[dataset];
  const metric = analytics.metrics[meta.metric];
  if (!metric || !metric.details) return [];
  if (meta.source === 'worker_load') {
    const rows = metric.details.rows;
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  }
  if (meta.source === 'distribution') {
    const rows = metric.details.rows;
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  }
  const items = metric.details.items;
  return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

export function buildReportDocument(params: {
  definition: ReportDefinition;
  analytics: BoardAnalyticsResult;
  title: string;
  generatedAt?: string;
}): ReportDocument {
  const { definition, analytics } = params;
  const kpis: ReportKpiDocument[] = [];
  const seenMetrics = new Set<MetricId>();
  const footnotes: Array<{ metric: MetricId; text: string }> = [];
  const seenFootnote = new Set<MetricId>();
  const addFootnote = (metric: MetricId) => {
    if (seenFootnote.has(metric)) return;
    seenFootnote.add(metric);
    footnotes.push({ metric, text: METRIC_CATALOG[metric].title + ': ' + METRIC_CATALOG[metric].description });
  };

  for (const section of definition.sections) {
    if (section.type !== 'kpi_row') continue;
    for (const metric of section.metrics) {
      if (seenMetrics.has(metric)) continue;
      seenMetrics.add(metric);
      const result = analytics.metrics[metric];
      const value = result ? result.value : null;
      const unit = METRIC_CATALOG[metric].unit;
      const previous = analytics.comparison?.metrics[metric];
      kpis.push({
        metric,
        title: METRIC_CATALOG[metric].title,
        value,
        unit,
        display: formatMetricValue(value, unit),
        previous_value: typeof previous === 'number' ? previous : null,
      });
      addFootnote(metric);
    }
  }

  const tables: ReportTableDocument[] = [];
  for (const section of definition.sections) {
    if (section.type !== 'table') continue;
    const meta = REPORT_DATASETS[section.dataset];
    addFootnote(meta.metric);
    const sourceRows = datasetRows(analytics, section.dataset);
    const sorted = sortTableRows(sourceRows, section.sort);
    const limited = sorted.slice(0, section.limit).map((row) => {
      const projected: Record<string, unknown> = {};
      for (const column of section.columns) projected[column] = row[column] ?? null;
      return projected;
    });
    tables.push({
      title: section.title,
      dataset: section.dataset,
      columns: [...section.columns],
      column_labels: section.columns.map((column) => meta.columns[column as keyof typeof meta.columns] ?? column),
      rows: limited,
      total_rows: sorted.length,
      truncated: sorted.length > limited.length,
    });
  }

  return {
    title: params.title,
    period: analytics.period,
    comparison_period: analytics.comparison_period,
    generated_at: params.generatedAt ?? analytics.generated_at,
    timezone: 'UTC',
    kpis,
    tables,
    warnings: [...analytics.warnings],
    footnotes,
  };
}

export function renderReportChat(doc: ReportDocument, maxChars = 3500): string {
  const lines: string[] = [];
  lines.push(doc.title);
  lines.push('Период: ' + periodRangeTextUtc(doc.period));
  if (doc.comparison_period) {
    lines.push('Сравнение: ' + periodRangeTextUtc(doc.comparison_period));
  }
  lines.push('');
  if (doc.kpis.length > 0) {
    lines.push('KPI:');
    for (const kpi of doc.kpis) {
      const previous =
        kpi.previous_value !== null && kpi.value !== null
          ? ' (пред. период: ' + formatMetricValue(kpi.previous_value, kpi.unit) + ')'
          : '';
      lines.push('- ' + kpi.title + ': ' + kpi.display + previous);
    }
    lines.push('');
  }
  for (const table of doc.tables) {
    lines.push(table.title + ' (всего ' + table.total_rows + '):');
    const shown = Math.min(table.rows.length, 10);
    for (const row of table.rows.slice(0, shown)) {
      const parts = table.columns.map(
        (column, index) => table.column_labels[index] + ': ' + formatCellText(row[column], 120),
      );
      lines.push('- ' + parts.join(' · '));
    }
    if (table.total_rows > shown) {
      lines.push('… показаны первые ' + shown + ' из ' + table.total_rows);
    }
    lines.push('');
  }
  if (doc.warnings.length > 0) {
    lines.push('Предупреждения: ' + doc.warnings.join(', '));
  }
  if (doc.footnotes.length > 0) {
    const notes = doc.footnotes.slice(0, 6).map((note) => note.text).join(' ');
    lines.push('Сноска: ' + notes);
  }
  let text = lines.join('\n').trim();
  if (text.length > maxChars) {
    text = text.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
  }
  return text;
}

export function buildReportXlsxPlan(doc: ReportDocument): ReportXlsxPlan {
  const warnings: string[] = [];
  const date = isoDate(doc.generated_at);
  const filename = safeFileBase(doc.title) + '-' + date + '.xlsx';

  const summaryHeaders = ['Раздел', 'Значение', 'Пред. период'];
  const summaryRows: Array<Array<string | number | boolean | null>> = [
    ['Период', periodRangeTextUtc(doc.period), doc.comparison_period ? periodRangeTextUtc(doc.comparison_period) : null],
    ['Сформирован (UTC)', doc.generated_at, null],
  ];
  for (const kpi of doc.kpis) {
    summaryRows.push([
      kpi.title,
      kpi.display,
      kpi.previous_value !== null ? formatMetricValue(kpi.previous_value, kpi.unit) : null,
    ]);
  }
  if (doc.warnings.length > 0) {
    summaryRows.push(['Предупреждения', xlsxCell(doc.warnings.join(', ')), null]);
  }
  for (const footnote of doc.footnotes.slice(0, 10)) {
    summaryRows.push(['Сноска', xlsxCell(footnote.text), null]);
  }

  let cellsUsed = summaryHeaders.length + summaryRows.length * 3;
  let textUsed = 0;
  for (const header of summaryHeaders) textUsed += header.length;
  for (const row of summaryRows) {
    for (const cell of row) textUsed += xlsxCellTextLength(cell);
  }

  const sheets: ReportXlsxPlan['sheets'] = [
    { name: 'Сводка', headers: summaryHeaders, rows: summaryRows },
  ];

  const tables = doc.tables;
  if (tables.length > XLSX_MAX_SHEETS - 1) {
    warnings.push('xlsx_table_limit');
  }
  for (const table of tables.slice(0, XLSX_MAX_SHEETS - 1)) {
    const columnCount = table.columns.length;
    if (columnCount === 0) continue;
    const headers = table.column_labels.map((label) => xlsxCell(label) as string);
    const headerText = headers.reduce((sum, label) => sum + label.length, 0);
    if (cellsUsed + columnCount > XLSX_MAX_CELLS || textUsed + headerText > XLSX_MAX_TEXT) {
      warnings.push('xlsx_truncated_table:' + table.title);
      continue;
    }
    cellsUsed += columnCount;
    textUsed += headerText;
    const rows: Array<Array<string | number | boolean | null>> = [];
    for (const row of table.rows) {
      if (rows.length >= XLSX_MAX_ROWS_PER_SHEET) break;
      if (cellsUsed + columnCount > XLSX_MAX_CELLS) {
        warnings.push('xlsx_truncated_table:' + table.title);
        break;
      }
      const cells = table.columns.map((column) => xlsxCell(row[column]));
      let rowText = 0;
      for (const cell of cells) rowText += xlsxCellTextLength(cell);
      if (textUsed + rowText > XLSX_MAX_TEXT) {
        warnings.push('xlsx_truncated_table:' + table.title);
        break;
      }
      cellsUsed += columnCount;
      textUsed += rowText;
      rows.push(cells);
    }
    if (rows.length < table.rows.length) {
      if (!warnings.includes('xlsx_truncated_table:' + table.title)) {
        warnings.push('xlsx_truncated_table:' + table.title);
      }
    }
    const name = table.title.replace(/[\\/?*\[\]:]/g, ' ').trim().slice(0, 31) || 'Table';
    sheets.push({ name, headers, rows });
  }

  return { filename, sheets, warnings };
}

export function buildReportPdfPlan(doc: ReportDocument): ReportPdfPlan {
  const warnings: string[] = [];
  const date = isoDate(doc.generated_at);
  const filename = safeFileBase(doc.title) + '-' + date + '.pdf';
  const title = doc.title.slice(0, 200);
  const sections: ReportPdfPlan['sections'] = [];
  let textBudget = title.length;

  const addText = (value: string): string => {
    const sliced = value.length > 400 ? value.slice(0, 399) + '…' : value;
    textBudget += sliced.length;
    return sliced;
  };

  const summaryParagraphs = [
    addText('Период: ' + periodRangeTextUtc(doc.period)),
  ];
  if (doc.comparison_period) {
    summaryParagraphs.push(addText('Сравнение: ' + periodRangeTextUtc(doc.comparison_period)));
  }
  summaryParagraphs.push(addText('Сформирован: ' + doc.generated_at + ' (UTC)'));
  const summaryBullets: string[] = [];
  for (const kpi of doc.kpis) {
    if (summaryBullets.length >= PDF_MAX_BULLETS - 1) break;
    const previous =
      kpi.previous_value !== null && kpi.value !== null
        ? ' (пред.: ' + formatMetricValue(kpi.previous_value, kpi.unit) + ')'
        : '';
    const rawLine = kpi.title + ': ' + kpi.display + previous;
    if (textBudget + Math.min(400, rawLine.length) > PDF_MAX_CHARS) break;
    summaryBullets.push(addText(rawLine));
  }
  textBudget += 'Сводка'.length;
  sections.push({ heading: 'Сводка', paragraphs: summaryParagraphs, bullets: summaryBullets });

  for (const table of doc.tables) {
    if (sections.length >= PDF_MAX_SECTIONS - 1) {
      warnings.push('pdf_section_limit');
      break;
    }
    const headingText = table.title.slice(0, 200);
    if (textBudget + headingText.length >= PDF_MAX_CHARS) {
      warnings.push('pdf_section_limit');
      break;
    }
    textBudget += headingText.length;
    const bullets: string[] = [];
    const noteNeeded = table.total_rows > Math.min(table.rows.length, PDF_MAX_TABLE_ROWS);
    const rowBudget = table.rows.length > PDF_MAX_TABLE_ROWS ? PDF_MAX_TABLE_ROWS - 1 : PDF_MAX_TABLE_ROWS;
    let addedRows = 0;
    for (const row of table.rows.slice(0, rowBudget)) {
      if (bullets.length >= PDF_MAX_BULLETS - 1) break;
      if (textBudget >= PDF_MAX_CHARS) break;
      const parts = table.columns.map(
        (column, index) => table.column_labels[index] + ': ' + formatCellText(row[column], 120),
      );
      let line = parts.join(' · ');
      if (line.length > 400) line = line.slice(0, 399) + '…';
      if (textBudget + line.length > PDF_MAX_CHARS) break;
      textBudget += line.length;
      bullets.push(line);
      addedRows += 1;
    }
    const remaining = table.total_rows - addedRows;
    if ((noteNeeded || remaining > 0) && bullets.length < PDF_MAX_BULLETS) {
      const note = 'Показаны первые ' + addedRows + ' из ' + table.total_rows;
      if (textBudget + note.length <= PDF_MAX_CHARS) {
        textBudget += note.length;
        bullets.push(note);
      }
    }
    if (!bullets.length) {
      bullets.push('Нет данных');
      textBudget += 'Нет данных'.length;
    }
    sections.push({ heading: headingText, bullets });
  }

  if ((doc.warnings.length > 0 || doc.footnotes.length > 0) && sections.length < PDF_MAX_SECTIONS) {
    textBudget += 'Сноски'.length;
    const paragraphs = doc.warnings.length > 0 && textBudget < PDF_MAX_CHARS
      ? [addText('Предупреждения: ' + doc.warnings.join(', '))]
      : undefined;
    const footnotes: string[] = [];
    for (const footnote of doc.footnotes.slice(0, PDF_MAX_BULLETS)) {
      if (textBudget + Math.min(400, footnote.text.length) > PDF_MAX_CHARS) break;
      footnotes.push(addText(footnote.text));
    }
    sections.push({
      heading: 'Сноски',
      ...(paragraphs ? { paragraphs } : {}),
      ...(footnotes.length ? { bullets: footnotes } : {}),
    });
  }

  return { title, filename, sections, warnings };
}

export function buildReportFilePlan(
  format: 'xlsx' | 'pdf',
  doc: ReportDocument,
): { tool: 'create_xlsx' | 'create_pdf'; args: Record<string, unknown>; warnings: string[]; filename: string } {
  if (format === 'xlsx') {
    const plan = buildReportXlsxPlan(doc);
    return {
      tool: 'create_xlsx',
      args: { filename: plan.filename, sheets: plan.sheets },
      warnings: plan.warnings,
      filename: plan.filename,
    };
  }
  const plan = buildReportPdfPlan(doc);
  return {
    tool: 'create_pdf',
    args: { title: plan.title, filename: plan.filename, sections: plan.sections },
    warnings: plan.warnings,
    filename: plan.filename,
  };
}
