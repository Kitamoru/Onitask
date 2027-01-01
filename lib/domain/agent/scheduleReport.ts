// lib/domain/agent/scheduleReport.ts
// MCP/assistant tool schedule_report: расписание доставки сохранённого отчёта
// в связанный Telegram-чат. Только owner/admin; MCP-ключ дополнительно требует
// canSendMessages=true и активного владельца-человека. Время доставки — в
// IANA-таймзоне расписания, период отчёта — UTC.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, forbidden, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import {
  REPORT_FORMATS,
  validateReportDefinition,
  type ReportFormat,
} from '../../../src/lib/server/reporting/definition';
import {
  computeNextRunAt,
  validateScheduleTiming,
  type ScheduleFrequency,
} from '../../../src/lib/server/reporting/schedule';
import { canViewReport } from './saveReport';

export const MAX_ACTIVE_SCHEDULES = 50;

export const REPORT_SCHEDULE_SELECT =
  'id, workspace_id, report_id, chat_id, message_thread_id, format, frequency, day_of_week, day_of_month, time_of_day, timezone, enabled, next_run_at, last_run_at, last_status, last_error, attempts, created_by, created_at, updated_at';

export interface ScheduleActor {
  role: string;
  workerId: string | null;
  isAssistant: boolean;
}

export interface ReportScheduleInfo {
  id: string;
  workspace_id: string;
  report_id: string;
  chat_id: number;
  message_thread_id: number | null;
  format: ReportFormat;
  frequency: ScheduleFrequency;
  day_of_week: number | null;
  day_of_month: number | null;
  time_of_day: string;
  timezone: string;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  attempts: number;
  created_by: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export function mapReportScheduleRow(row: Record<string, unknown>): ReportScheduleInfo {
  const toNumber = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value)
      ? value
      : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
        ? Number(value)
        : null;
  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    report_id: String(row.report_id),
    chat_id: Number(row.chat_id),
    message_thread_id: toNumber(row.message_thread_id),
    format: (row.format === 'xlsx' || row.format === 'pdf' ? row.format : 'chat') as ReportFormat,
    frequency: (row.frequency === 'weekly' || row.frequency === 'monthly' ? row.frequency : 'daily') as ScheduleFrequency,
    day_of_week: toNumber(row.day_of_week),
    day_of_month: toNumber(row.day_of_month),
    time_of_day: String(row.time_of_day ?? '00:00'),
    timezone: String(row.timezone ?? 'UTC'),
    enabled: row.enabled !== false,
    next_run_at: typeof row.next_run_at === 'string' ? row.next_run_at : null,
    last_run_at: typeof row.last_run_at === 'string' ? row.last_run_at : null,
    last_status: typeof row.last_status === 'string' ? row.last_status : null,
    last_error: typeof row.last_error === 'string' ? row.last_error : null,
    attempts: typeof row.attempts === 'number' ? row.attempts : 0,
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
  };
}

export function resolveScheduleActor(
  key: AgentKeyContext,
  actorWorkerId?: string | null,
): ScheduleActor {
  const role = key.keyOwnerRole ?? null;
  if (role !== 'owner' && role !== 'admin') {
    throw forbidden('Only owner/admin can manage report schedules.');
  }
  const isAssistant = typeof actorWorkerId === 'string' && actorWorkerId.trim().length > 0;
  if (isAssistant) {
    return { role, workerId: actorWorkerId!.trim(), isAssistant: true };
  }
  if (!key.canSendMessages) {
    throw forbidden('The API key cannot send messages (canSendMessages=false).');
  }
  if (!key.keyOwnerWorkerId) {
    throw forbidden('The API key has no active human owner.');
  }
  return { role, workerId: key.keyOwnerWorkerId, isAssistant: false };
}

function parseChatId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    throw invalidParams('chat_id must be an integer Telegram chat id.');
  }
  return raw;
}

function parseMessageThreadId(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw invalidParams('message_thread_id must be a positive integer.');
  }
  return raw;
}

function parseScheduleFormat(raw: unknown): ReportFormat {
  if (raw === undefined || raw === null) return 'chat';
  if (typeof raw !== 'string' || !(REPORT_FORMATS as readonly string[]).includes(raw)) {
    throw invalidParams('format must be chat, xlsx or pdf.');
  }
  return raw as ReportFormat;
}

export interface ScheduleReportParams {
  key: AgentKeyContext;
  agentName?: string;
  report_id?: unknown;
  chat_id?: unknown;
  message_thread_id?: unknown;
  format?: unknown;
  frequency?: unknown;
  day_of_week?: unknown;
  day_of_month?: unknown;
  time_of_day?: unknown;
  timezone?: unknown;
  actor_worker_id?: string | null;
  now?: Date;
}

export async function scheduleReport(
  params: ScheduleReportParams,
): Promise<DomainResult<{ schedule: ReportScheduleInfo }>> {
  try {
    const actor = resolveScheduleActor(params.key, params.actor_worker_id);
    if (typeof params.report_id !== 'string' || !params.report_id.trim()) {
      throw invalidParams('report_id is required.');
    }
    const reportId = params.report_id.trim();
    const chatId = parseChatId(params.chat_id);
    const messageThreadId = parseMessageThreadId(params.message_thread_id);
    const format = parseScheduleFormat(params.format);
    const timingResult = validateScheduleTiming({
      frequency: params.frequency,
      day_of_week: params.day_of_week,
      day_of_month: params.day_of_month,
      time_of_day: params.time_of_day,
      timezone: params.timezone,
    });
    if (!timingResult.ok) throw invalidParams(timingResult.error);
    const timing = timingResult.timing;

    const supabase = getSupabaseClient() as any;
    const { data: reportRow, error: reportError } = await supabase
      .from('report_definitions')
      .select('id, name, definition, visibility, created_by')
      .eq('workspace_id', params.key.workspaceId)
      .eq('id', reportId)
      .eq('is_archived', false)
      .maybeSingle();
    if (reportError) {
      console.error('scheduleReport: report query error', reportError);
      throw internalError('Failed to load report.');
    }
    if (!reportRow) throw invalidParams('Report not found.');
    if (
      !canViewReport(actor.role, actor.workerId, {
        visibility: (reportRow.visibility as string | null) ?? null,
        created_by: (reportRow.created_by as string | null) ?? null,
      })
    ) {
      throw forbidden('Report is private.');
    }
    const definitionResult = validateReportDefinition(reportRow.definition);
    if (!definitionResult.ok) throw invalidParams('Saved report definition is invalid.');

    const { data: chatRow, error: chatError } = await supabase
      .from('workspace_telegram_chats')
      .select('chat_id')
      .eq('workspace_id', params.key.workspaceId)
      .eq('chat_id', chatId)
      .eq('is_active', true)
      .maybeSingle();
    if (chatError) {
      console.error('scheduleReport: chat query error', chatError);
      throw internalError('Failed to check Telegram chat.');
    }
    if (!chatRow) throw invalidParams('Chat is not linked to this workspace or is inactive.');

    const { data: activeRows, error: activeError } = await supabase
      .from('report_schedules')
      .select('id')
      .eq('workspace_id', params.key.workspaceId)
      .eq('enabled', true);
    if (activeError) {
      console.error('scheduleReport: schedules query error', activeError);
      throw internalError('Failed to check report schedules.');
    }
    if (((activeRows ?? []) as Array<unknown>).length >= MAX_ACTIVE_SCHEDULES) {
      throw invalidParams(
        'Schedule limit reached (max ' + MAX_ACTIVE_SCHEDULES + ' active schedules per workspace).',
      );
    }

    const now = params.now ?? new Date();
    const nextRunAt = computeNextRunAt(timing, now);
    const { data: inserted, error: insertError } = await supabase
      .from('report_schedules')
      .insert({
        workspace_id: params.key.workspaceId,
        report_id: reportId,
        created_by: actor.workerId,
        chat_id: chatId,
        message_thread_id: messageThreadId,
        format,
        frequency: timing.frequency,
        day_of_week: timing.day_of_week,
        day_of_month: timing.day_of_month,
        time_of_day: timing.time_of_day,
        timezone: timing.timezone,
        enabled: true,
        next_run_at: nextRunAt,
        attempts: 0,
      })
      .select(REPORT_SCHEDULE_SELECT)
      .single();
    if (insertError) {
      console.error('scheduleReport: insert error', insertError);
      throw internalError('Failed to create report schedule.');
    }
    return { success: true, schedule: mapReportScheduleRow(inserted as Record<string, unknown>) };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('scheduleReport: unexpected error', error);
    throw internalError('Failed to create report schedule.');
  }
}
