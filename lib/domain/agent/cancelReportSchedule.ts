// lib/domain/agent/cancelReportSchedule.ts
// MCP/assistant tool cancel_report_schedule: выключить расписание отчёта
// (enabled=false; идемпотентно). Только owner/admin.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import { resolveScheduleActor } from './scheduleReport';

export interface CancelReportScheduleParams {
  key: AgentKeyContext;
  agentName?: string;
  schedule_id?: unknown;
  actor_worker_id?: string | null;
}

export async function cancelReportSchedule(
  params: CancelReportScheduleParams,
): Promise<DomainResult<{ schedule_id: string; enabled: false }>> {
  try {
    resolveScheduleActor(params.key, params.actor_worker_id);
    if (typeof params.schedule_id !== 'string' || !params.schedule_id.trim()) {
      throw invalidParams('schedule_id is required.');
    }
    const scheduleId = params.schedule_id.trim();
    const supabase = getSupabaseClient() as any;
    const { data: updated, error } = await supabase
      .from('report_schedules')
      .update({ enabled: false })
      .eq('id', scheduleId)
      .eq('workspace_id', params.key.workspaceId)
      .select('id, enabled')
      .maybeSingle();
    if (error) {
      console.error('cancelReportSchedule: update error', error);
      throw internalError('Failed to cancel report schedule.');
    }
    if (!updated) throw invalidParams('Schedule not found.');
    return { success: true, schedule_id: scheduleId, enabled: false };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('cancelReportSchedule: unexpected error', error);
    throw internalError('Failed to cancel report schedule.');
  }
}
