// lib/domain/agent/createReport.ts
// MCP/assistant tool create_report: резолвит шаблон/сохранённый отчёт/definition,
// считает аналитику на сервере, собирает ReportDocument и рендерит markdown.
// Для xlsx/pdf в ассистенте возвращает план файла (include_file=true) — сам
// файл собирают существующие билдеры files.ts. В MCP файл не передаётся:
// ответ содержит markdown и компактную сводку.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, forbidden, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import {
  validateReportDefinition,
  requiredMetricsForDefinition,
  maxTableLimitForDefinition,
  REPORT_FORMATS,
  REPORT_LIMITS,
  type ReportDefinition,
  type ReportFormat,
} from '../../../src/lib/server/reporting/definition';
import { getBuiltinTemplate, BUILTIN_REPORT_TEMPLATES } from '../../../src/lib/server/reporting/templates';
import { loadBoardAnalytics } from '../../../src/lib/server/reporting/loadBoardAnalytics';
import {
  buildReportDocument,
  renderReportChat,
  buildReportFilePlan,
  type ReportDocument,
} from '../../../src/lib/server/reporting/renderReport';
import { canViewReport, saveReportRecord, type SavedReportInfo } from './saveReport';

export interface CreateReportFilePlan {
  tool: 'create_xlsx' | 'create_pdf';
  filename: string;
  args: Record<string, unknown>;
  warnings: string[];
}

export interface CreateReportSummary {
  period: ReportDocument['period'];
  comparison_period: ReportDocument['comparison_period'];
  kpis: Array<{
    metric: string;
    title: string;
    value: number | null;
    display: string;
    previous_value: number | null;
  }>;
  tables: Array<{
    title: string;
    dataset: string;
    columns: string[];
    row_count: number;
    total_rows: number;
    truncated: boolean;
  }>;
  warnings: string[];
}

export interface CreateReportResult {
  title: string;
  format: ReportFormat;
  delivered_format: 'chat' | 'xlsx' | 'pdf';
  markdown: string;
  summary: CreateReportSummary;
  file: CreateReportFilePlan | null;
  saved_report?: SavedReportInfo;
}

export interface CreateReportParams {
  key: AgentKeyContext;
  agentName?: string;
  template_id?: unknown;
  report_id?: unknown;
  definition?: unknown;
  format?: unknown;
  title?: unknown;
  save_as?: unknown;
  include_file?: unknown;
  actor_worker_id?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFormat(raw: unknown): ReportFormat | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !(REPORT_FORMATS as readonly string[]).includes(raw)) {
    throw invalidParams('format must be chat, xlsx or pdf.');
  }
  return raw as ReportFormat;
}

function parseTitle(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw invalidParams('title must be a string.');
  const title = raw.trim();
  if (!title || title.length > REPORT_LIMITS.maxTitle) {
    throw invalidParams('title must be 1..' + REPORT_LIMITS.maxTitle + ' characters.');
  }
  return title;
}

function parseSaveAs(raw: unknown): { name: string; visibility?: 'private' | 'workspace' } | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw invalidParams('save_as must be an object.');
  for (const key of Object.keys(raw)) {
    if (key !== 'name' && key !== 'visibility') {
      throw invalidParams('save_as.' + key + ' is not supported.');
    }
  }
  if (typeof raw.name !== 'string') throw invalidParams('save_as.name must be a string.');
  const name = raw.name.trim();
  if (!name || name.length > 120) throw invalidParams('save_as.name must be 1..120 characters.');
  let visibility: 'private' | 'workspace' | undefined;
  if (raw.visibility !== undefined && raw.visibility !== null) {
    if (raw.visibility !== 'private' && raw.visibility !== 'workspace') {
      throw invalidParams('save_as.visibility must be private or workspace.');
    }
    visibility = raw.visibility;
  }
  return { name, ...(visibility ? { visibility } : {}) };
}

export async function createReport(
  params: CreateReportParams,
): Promise<DomainResult<CreateReportResult>> {
  try {
    const requestedFormat = parseFormat(params.format);
    const requestedTitle = parseTitle(params.title);
    const saveAs = parseSaveAs(params.save_as);
    const includeFile = params.include_file === true;
    const actorWorkerId = params.actor_worker_id ?? params.key.keyOwnerWorkerId ?? null;
    const actorRole = params.key.keyOwnerRole ?? null;

    const providedSources = [
      params.template_id !== undefined && params.template_id !== null,
      params.report_id !== undefined && params.report_id !== null,
      params.definition !== undefined && params.definition !== null,
    ].filter(Boolean).length;
    if (providedSources !== 1) {
      throw invalidParams('Provide exactly one of template_id, report_id or definition.');
    }

    let definition: ReportDefinition;
    let defaultTitle: string;
    const supabase = getSupabaseClient() as any;

    if (params.template_id !== undefined && params.template_id !== null) {
      if (typeof params.template_id !== 'string') throw invalidParams('template_id must be a string.');
      const template = getBuiltinTemplate(params.template_id);
      if (!template) {
        throw invalidParams(
          'Unknown template_id. Available: ' + BUILTIN_REPORT_TEMPLATES.map((item) => item.id).join(', ') + '.',
        );
      }
      definition = template.definition;
      defaultTitle = template.definition.title ?? template.name;
    } else if (params.report_id !== undefined && params.report_id !== null) {
      if (typeof params.report_id !== 'string') throw invalidParams('report_id must be a string.');
      const { data: row, error } = await supabase
        .from('report_definitions')
        .select('id, name, definition, visibility, created_by')
        .eq('workspace_id', params.key.workspaceId)
        .eq('id', params.report_id)
        .eq('is_archived', false)
        .maybeSingle();
      if (error) {
        console.error('createReport: report query error', error);
        throw internalError('Failed to load report.');
      }
      if (!row) throw invalidParams('Report not found.');
      if (
        !canViewReport(actorRole, actorWorkerId, {
          visibility: (row.visibility as string | null) ?? null,
          created_by: (row.created_by as string | null) ?? null,
        })
      ) {
        throw forbidden('Report is private.');
      }
      const definitionResult = validateReportDefinition(row.definition);
      if (!definitionResult.ok) {
        throw internalError('Saved report definition is invalid.');
      }
      definition = definitionResult.definition;
      defaultTitle = String(row.name);
    } else {
      const definitionResult = validateReportDefinition(params.definition);
      if (!definitionResult.ok) throw invalidParams(definitionResult.error);
      definition = definitionResult.definition;
      defaultTitle = definition.title ?? 'Отчёт';
    }

    const format = requestedFormat ?? definition.format ?? 'chat';
    const title = (requestedTitle ?? defaultTitle).trim() || 'Отчёт';
    const metrics = requiredMetricsForDefinition(definition);
    const limit = maxTableLimitForDefinition(definition);
    const analytics = await loadBoardAnalytics({
      workspaceId: params.key.workspaceId,
      metrics,
      period: definition.period,
      compare: definition.compare ?? null,
      filters: definition.filters,
      group_by: null,
      limit,
    });

    const document = buildReportDocument({ definition, analytics, title });
    const markdown = renderReportChat(document);
    const summaryWarnings = [...document.warnings];
    let file: CreateReportFilePlan | null = null;
    let deliveredFormat: 'chat' | 'xlsx' | 'pdf' = 'chat';

    if ((format === 'xlsx' || format === 'pdf') && includeFile) {
      const plan = buildReportFilePlan(format, document);
      for (const warning of plan.warnings) {
        if (!summaryWarnings.includes(warning)) summaryWarnings.push(warning);
      }
      file = { tool: plan.tool, filename: plan.filename, args: plan.args, warnings: plan.warnings };
      deliveredFormat = format;
    } else if (format !== 'chat') {
      if (!summaryWarnings.includes('file_format_only_in_assistant')) {
        summaryWarnings.push('file_format_only_in_assistant');
      }
    }

    let savedReport: SavedReportInfo | undefined;
    if (saveAs) {
      savedReport = await saveReportRecord({
        workspaceId: params.key.workspaceId,
        actorWorkerId,
        actorRole,
        name: saveAs.name,
        definition,
        visibility: saveAs.visibility,
      });
    }

    const summary: CreateReportSummary = {
      period: document.period,
      comparison_period: document.comparison_period,
      kpis: document.kpis.map((kpi) => ({
        metric: kpi.metric,
        title: kpi.title,
        value: kpi.value,
        display: kpi.display,
        previous_value: kpi.previous_value,
      })),
      tables: document.tables.map((table) => ({
        title: table.title,
        dataset: table.dataset,
        columns: table.columns,
        row_count: table.rows.length,
        total_rows: table.total_rows,
        truncated: table.truncated,
      })),
      warnings: summaryWarnings,
    };

    return {
      success: true,
      title,
      format,
      delivered_format: deliveredFormat,
      markdown,
      summary,
      file,
      ...(savedReport ? { saved_report: savedReport } : {}),
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('createReport: unexpected error', error);
    throw internalError('Failed to create report.');
  }
}
