// lib/domain/agent/recurringTaskTools.ts
// Повторяющиеся задачи из шаблонов (MCP + ассистент):
//   create_recurring_task / cancel_recurring_task — owner/admin;
//   list_recurring_tasks — участникам (read-only).
// Исполнение — /api/automation/sweep (pg_cron) через атомарный RPC
// run_recurring_task; next_run_at считается тем же модулем, что и у отчётов
// (IANA timezone, UTC-хранение).

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, forbidden, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import {
  computeNextRunAt,
  validateScheduleTiming,
  type ScheduleFrequency,
} from '@/lib/server/reporting/schedule';
import { resolveTemplateAdminActor } from './taskTemplateTools';

export const MAX_ACTIVE_RECURRING_TASKS = 50;

const RECURRING_SELECT =
  'id, workspace_id, template_id, name, frequency, day_of_week, day_of_month, time_of_day, timezone, enabled, next_run_at, last_run_at, last_status, last_error, attempts, created_by, created_at, updated_at';

export interface RecurringTaskInfo {
  id: string;
  template_id: string;
  name: string | null;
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

function toNullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

export function mapRecurringTaskRow(row: Record<string, unknown>): RecurringTaskInfo {
  return {
    id: String(row.id),
    template_id: String(row.template_id),
    name: typeof row.name === 'string' ? row.name : null,
    frequency: (row.frequency === 'weekly' || row.frequency === 'monthly'
      ? row.frequency
      : 'daily') as ScheduleFrequency,
    day_of_week: toNullableNumber(row.day_of_week),
    day_of_month: toNullableNumber(row.day_of_month),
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

function parseRecurringName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw invalidParams('name must be a string.');
  const name = raw.trim();
  if (!name || name.length > 120) throw invalidParams('name must be 1..120 characters.');
  return name;
}

export interface CreateRecurringTaskParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
  template_id?: unknown;
  name?: unknown;
  frequency?: unknown;
  day_of_week?: unknown;
  day_of_month?: unknown;
  time_of_day?: unknown;
  timezone?: unknown;
  now?: Date;
}

export async function createRecurringTask(
  params: CreateRecurringTaskParams,
): Promise<DomainResult<{ recurring: RecurringTaskInfo }>> {
  try {
    const supabase = getSupabaseClient() as any;
    const actor = await resolveTemplateAdminActor(supabase, params.key, params.actor_worker_id);
    if (typeof params.template_id !== 'string' || !params.template_id.trim()) {
      throw invalidParams('template_id is required.');
    }
    const templateId = params.template_id.trim();
    const name = parseRecurringName(params.name);
    const timingResult = validateScheduleTiming({
      frequency: params.frequency,
      day_of_week: params.day_of_week,
      day_of_month: params.day_of_month,
      time_of_day: params.time_of_day,
      timezone: params.timezone,
    });
    if (!timingResult.ok) throw invalidParams(timingResult.error);
    const timing = timingResult.timing;

    const { data: template, error: templateError } = await supabase
      .from('task_templates')
      .select('id')
      .eq('id', templateId)
      .eq('workspace_id', params.key.workspaceId)
      .eq('is_archived', false)
      .maybeSingle();
    if (templateError) {
      console.error('createRecurringTask: template query error', templateError);
      throw internalError('Failed to load task template.');
    }
    if (!template) throw invalidParams('Template not found.');

    const { data: activeRows, error: activeError } = await supabase
      .from('recurring_tasks')
      .select('id')
      .eq('workspace_id', params.key.workspaceId)
      .eq('enabled', true);
    if (activeError) {
      console.error('createRecurringTask: active query error', activeError);
      throw internalError('Failed to check recurring tasks.');
    }
    if (((activeRows ?? []) as Array<unknown>).length >= MAX_ACTIVE_RECURRING_TASKS) {
      throw invalidParams(
        'Recurring task limit reached (max ' +
          MAX_ACTIVE_RECURRING_TASKS +
          ' active per workspace).',
      );
    }

    const now = params.now ?? new Date();
    const nextRunAt = computeNextRunAt(timing, now);
    const { data: inserted, error: insertError } = await supabase
      .from('recurring_tasks')
      .insert({
        workspace_id: params.key.workspaceId,
        template_id: templateId,
        name,
        frequency: timing.frequency,
        day_of_week: timing.day_of_week,
        day_of_month: timing.day_of_month,
        time_of_day: timing.time_of_day,
        timezone: timing.timezone,
        enabled: true,
        next_run_at: nextRunAt,
        attempts: 0,
        created_by: actor.workerId,
      })
      .select(RECURRING_SELECT)
      .single();
    if (insertError) {
      console.error('createRecurringTask: insert error', insertError);
      throw internalError('Failed to create recurring task.');
    }
    return { success: true, recurring: mapRecurringTaskRow(inserted as Record<string, unknown>) };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('createRecurringTask: unexpected error', error);
    throw internalError('Failed to create recurring task.');
  }
}

export interface ListRecurringTasksParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
}

export async function listRecurringTasks(
  params: ListRecurringTasksParams,
): Promise<DomainResult<{ recurring_tasks: Array<RecurringTaskInfo & { template_name: string | null }> }>> {
  try {
    const supabase = getSupabaseClient() as any;
    const { data, error } = await supabase
      .from('recurring_tasks')
      .select(RECURRING_SELECT)
      .eq('workspace_id', params.key.workspaceId)
      .order('next_run_at', { ascending: true })
      .limit(100);
    if (error) {
      console.error('listRecurringTasks: query error', error);
      throw internalError('Failed to list recurring tasks.');
    }
    const rows = ((data ?? []) as Array<Record<string, unknown>>).map(mapRecurringTaskRow);
    const templateIds = [...new Set(rows.map((row) => row.template_id))];
    const nameById = new Map<string, string>();
    if (templateIds.length > 0) {
      const { data: templates, error: templatesError } = await supabase
        .from('task_templates')
        .select('id, name')
        .eq('workspace_id', params.key.workspaceId)
        .in('id', templateIds);
      if (templatesError) {
        console.error('listRecurringTasks: templates query error', templatesError);
        throw internalError('Failed to load template names.');
      }
      for (const row of (templates ?? []) as Array<Record<string, unknown>>) {
        nameById.set(String(row.id), String(row.name));
      }
    }
    return {
      success: true,
      recurring_tasks: rows.map((row) => ({
        ...row,
        template_name: nameById.get(row.template_id) ?? null,
      })),
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('listRecurringTasks: unexpected error', error);
    throw internalError('Failed to list recurring tasks.');
  }
}

export interface CancelRecurringTaskParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
  recurring_id?: unknown;
}

export async function cancelRecurringTask(
  params: CancelRecurringTaskParams,
): Promise<DomainResult<{ recurring_id: string; enabled: false }>> {
  try {
    if (typeof params.recurring_id !== 'string' || !params.recurring_id.trim()) {
      throw invalidParams('recurring_id is required.');
    }
    const recurringId = params.recurring_id.trim();
    const supabase = getSupabaseClient() as any;
    await resolveTemplateAdminActor(supabase, params.key, params.actor_worker_id);
    const { data: loaded, error: loadError } = await supabase
      .from('recurring_tasks')
      .select('id')
      .eq('id', recurringId)
      .eq('workspace_id', params.key.workspaceId)
      .maybeSingle();
    if (loadError) {
      console.error('cancelRecurringTask: load error', loadError);
      throw internalError('Failed to load recurring task.');
    }
    if (!loaded) throw invalidParams('Recurring task not found.');
    const { data: updated, error: updateError } = await supabase
      .from('recurring_tasks')
      .update({ enabled: false })
      .eq('id', recurringId)
      .eq('workspace_id', params.key.workspaceId)
      .select('id, enabled')
      .maybeSingle();
    if (updateError) {
      console.error('cancelRecurringTask: update error', updateError);
      throw internalError('Failed to cancel recurring task.');
    }
    if (!updated) throw invalidParams('Recurring task not found.');
    return { success: true, recurring_id: recurringId, enabled: false };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('cancelRecurringTask: unexpected error', error);
    throw internalError('Failed to cancel recurring task.');
  }
}
