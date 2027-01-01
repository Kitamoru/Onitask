// lib/domain/agent/listReportSchedules.ts
// MCP/assistant tool list_report_schedules: расписания отчётов workspace
// (только owner/admin). Возвращает метаданные и имя отчёта.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import {
  REPORT_SCHEDULE_SELECT,
  mapReportScheduleRow,
  resolveScheduleActor,
  type ReportScheduleInfo,
} from './scheduleReport';

export interface ReportScheduleListItem extends ReportScheduleInfo {
  report_name: string | null;
}

export interface ListReportSchedulesParams {
  key: AgentKeyContext;
  agentName?: string;
  report_id?: unknown;
  actor_worker_id?: string | null;
}

export async function listReportSchedules(
  params: ListReportSchedulesParams,
): Promise<DomainResult<{ schedules: ReportScheduleListItem[] }>> {
  try {
    resolveScheduleActor(params.key, params.actor_worker_id);
    let reportId: string | null = null;
    if (params.report_id !== undefined && params.report_id !== null) {
      if (typeof params.report_id !== 'string' || !params.report_id.trim()) {
        throw invalidParams('report_id must be a non-empty string.');
      }
      reportId = params.report_id.trim();
    }
    const supabase = getSupabaseClient() as any;
    let query = supabase
      .from('report_schedules')
      .select(REPORT_SCHEDULE_SELECT)
      .eq('workspace_id', params.key.workspaceId);
    if (reportId) query = query.eq('report_id', reportId);
    const { data, error } = await query.order('next_run_at', { ascending: true }).limit(100);
    if (error) {
      console.error('listReportSchedules: query error', error);
      throw internalError('Failed to list report schedules.');
    }
    const rows = (data ?? []) as Array<Record<string, unknown>>;
    const reportIds = [...new Set(rows.map((row) => String(row.report_id)))];
    const nameById = new Map<string, string>();
    if (reportIds.length > 0) {
      const { data: reports, error: reportsError } = await supabase
        .from('report_definitions')
        .select('id, name')
        .eq('workspace_id', params.key.workspaceId)
        .in('id', reportIds);
      if (reportsError) {
        console.error('listReportSchedules: reports query error', reportsError);
        throw internalError('Failed to load report names.');
      }
      for (const row of (reports ?? []) as Array<Record<string, unknown>>) {
        nameById.set(String(row.id), String(row.name));
      }
    }
    const schedules: ReportScheduleListItem[] = rows.map((row) => {
      const mapped = mapReportScheduleRow(row);
      return { ...mapped, report_name: nameById.get(mapped.report_id) ?? null };
    });
    return { success: true, schedules };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('listReportSchedules: unexpected error', error);
    throw internalError('Failed to list report schedules.');
  }
}
