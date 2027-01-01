// lib/domain/agent/calendarTools.ts
// Личный календарь по MCP (только личный контекст активного владельца ключа;
// в ассистент не включается — групповые чаты раскрыли бы личные события).
//   list_calendar_events, get_calendar_connection_status — чтение;
//   create/update/delete_calendar_event, update_calendar_reminder — только
//   локальные события provider='manual' своего profile_id.
// Внешние календари (yandex/outlook) — только чтение синхронизированных строк.
// Напоминания планирует существующий триггер 149 по enrichment_queue.

import crypto from 'node:crypto';
import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, forbidden, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import { topUpProfileRecurrences } from '../../server/calendarRecurrence';

const EVENT_SELECT =
  'id, title, description, start_at, end_at, is_all_day, provider, connection_id, reminder_minutes_before, recurrence_rule, recurrence_master_id, created_at, updated_at';
const MAX_RANGE_DAYS = 90;
const MAX_EVENT_DURATION_DAYS = 31;
const MAX_EVENT_QUERY_CHARS = 200;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
const CALENDAR_PROVIDERS = ['yandex', 'outlook', 'manual'] as const;

function roundDescription(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > 1000 ? trimmed.slice(0, 999).trimEnd() + '…' : trimmed;
}

function mapEvent(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    title: typeof row.title === 'string' ? row.title : '',
    description: roundDescription(row.description),
    start_at: typeof row.start_at === 'string' ? row.start_at : null,
    end_at: typeof row.end_at === 'string' ? row.end_at : null,
    is_all_day: row.is_all_day === true,
    provider: typeof row.provider === 'string' ? row.provider : 'manual',
    connection_id: typeof row.connection_id === 'string' ? row.connection_id : null,
    reminder_minutes_before:
      typeof row.reminder_minutes_before === 'number' ? row.reminder_minutes_before : null,
    recurrence_rule: typeof row.recurrence_rule === 'string' ? row.recurrence_rule : null,
    recurrence_master_id:
      typeof row.recurrence_master_id === 'string' ? row.recurrence_master_id : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
  };
}

async function resolveOwnerProfileId(supabase: any, key: AgentKeyContext): Promise<string> {
  if (!key.keyOwnerWorkerId) {
    throw forbidden('Calendar tools require an active human owner of the API key.');
  }
  const { data: worker, error } = await supabase
    .from('workers')
    .select('id, source_id, type, is_active')
    .eq('id', key.keyOwnerWorkerId)
    .eq('workspace_id', key.workspaceId)
    .maybeSingle();
  if (error) {
    console.error('calendarTools: key owner lookup error', error);
    throw internalError('Failed to resolve the key owner.');
  }
  if (
    !worker ||
    worker.is_active !== true ||
    worker.type !== 'human' ||
    typeof worker.source_id !== 'string' ||
    !worker.source_id
  ) {
    throw forbidden('Calendar tools require an active human owner of the API key.');
  }
  return worker.source_id;
}

function parseDateBound(raw: unknown, field: string): Date {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw invalidParams(field + ' is required (ISO date string).');
  }
  const parsed = Date.parse(raw.trim());
  if (!Number.isFinite(parsed)) {
    throw invalidParams(field + ' must be a valid ISO date string.');
  }
  return new Date(parsed);
}

function parseTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidParams('title must be a string.');
  const title = raw.trim();
  if (!title || title.length > 200) throw invalidParams('title must be 1..200 characters.');
  return title;
}

function parseDescription(raw: unknown): string | null {
  if (raw === null) return null;
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw invalidParams('description must be a string.');
  const text = raw.trim();
  if (text.length > 2000) throw invalidParams('description must be at most 2000 characters.');
  return text || null;
}

function parseReminder(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 1440) {
    throw invalidParams('reminder_minutes_before must be an integer between 0 and 1440 or null.');
  }
  return raw;
}

function parseAllDay(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'boolean') throw invalidParams('is_all_day must be a boolean.');
  return raw;
}

function assertRange(startAt: Date, endAt: Date): void {
  if (endAt.getTime() <= startAt.getTime()) {
    throw invalidParams('end_at must be after start_at.');
  }
  if (endAt.getTime() - startAt.getTime() > MAX_EVENT_DURATION_DAYS * 24 * 60 * 60 * 1000) {
    throw invalidParams('Event duration must be at most ' + MAX_EVENT_DURATION_DAYS + ' days.');
  }
}

async function loadOwnEvent(
  supabase: any,
  profileId: string,
  eventId: string,
): Promise<Record<string, unknown>> {
  const { data: row, error } = await supabase
    .from('calendar_events')
    .select(EVENT_SELECT)
    .eq('id', eventId)
    .eq('profile_id', profileId)
    .maybeSingle();
  if (error) {
    console.error('calendarTools: event lookup error', error);
    throw internalError('Failed to load calendar event.');
  }
  if (!row) throw invalidParams('Event not found.');
  return row as Record<string, unknown>;
}

function requireLocalEvent(row: Record<string, unknown>, action: string): void {
  if (row.provider !== 'manual') {
    throw invalidParams('Only local (manual) events can be ' + action + '.');
  }
}

export interface ListCalendarEventsParams {
  key: AgentKeyContext;
  agentName?: string;
  from?: unknown;
  to?: unknown;
  query?: unknown;
  provider?: unknown;
  limit?: unknown;
}

export async function listCalendarEvents(
  params: ListCalendarEventsParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    const from = parseDateBound(params.from, 'from');
    const to = parseDateBound(params.to, 'to');
    const rangeMs = to.getTime() - from.getTime();
    if (rangeMs <= 0) throw invalidParams('to must be after from.');
    if (rangeMs > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
      throw invalidParams('Date range must be at most ' + MAX_RANGE_DAYS + ' days.');
    }
    let searchQuery: string | null = null;
    if (params.query !== undefined && params.query !== null) {
      if (typeof params.query !== 'string') throw invalidParams('query must be a string.');
      const trimmed = params.query.trim();
      if (trimmed.length > MAX_EVENT_QUERY_CHARS) {
        throw invalidParams('query is too long (max ' + MAX_EVENT_QUERY_CHARS + ' characters).');
      }
      searchQuery = trimmed || null;
    }
    let provider: string | null = null;
    if (params.provider !== undefined && params.provider !== null) {
      if (
        typeof params.provider !== 'string' ||
        !(CALENDAR_PROVIDERS as readonly string[]).includes(params.provider)
      ) {
        throw invalidParams('provider must be yandex, outlook or manual.');
      }
      provider = params.provider;
    }
    let limit = DEFAULT_LIST_LIMIT;
    if (params.limit !== undefined && params.limit !== null) {
      if (
        typeof params.limit !== 'number' ||
        !Number.isInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > MAX_LIST_LIMIT
      ) {
        throw invalidParams('limit must be an integer between 1 and ' + MAX_LIST_LIMIT + '.');
      }
      limit = params.limit;
    }
    const supabase = getSupabaseClient() as any;
    const profileId = await resolveOwnerProfileId(supabase, params.key);
    try {
      await topUpProfileRecurrences(supabase, profileId);
    } catch (error) {
      console.warn('calendarTools: topUpProfileRecurrences failed', error instanceof Error ? error.message : error);
    }
    let query = supabase
      .from('calendar_events')
      .select(EVENT_SELECT)
      .eq('profile_id', profileId)
      .lt('start_at', to.toISOString())
      .gt('end_at', from.toISOString())
      .order('start_at', { ascending: true })
      .limit(200);
    if (provider) query = query.eq('provider', provider);
    const { data, error } = await query;
    if (error) {
      console.error('calendarTools: list events error', error);
      throw internalError('Failed to load calendar events.');
    }
    let rows = (data ?? []) as Array<Record<string, unknown>>;
    if (searchQuery) {
      const needle = searchQuery.toLowerCase();
      rows = rows.filter((row) => {
        const title = typeof row.title === 'string' ? row.title.toLowerCase() : '';
        const description = typeof row.description === 'string' ? row.description.toLowerCase() : '';
        return title.includes(needle) || description.includes(needle);
      });
    }
    const truncated = rows.length > limit;
    const events = rows.slice(0, limit).map(mapEvent);
    return {
      success: true,
      timezone: 'UTC',
      from: from.toISOString(),
      to: to.toISOString(),
      total: events.length,
      truncated,
      events,
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('listCalendarEvents: unexpected error', error);
    throw internalError('Failed to load calendar events.');
  }
}

export interface GetCalendarConnectionStatusParams {
  key: AgentKeyContext;
  agentName?: string;
}

export async function getCalendarConnectionStatus(
  params: GetCalendarConnectionStatusParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    const supabase = getSupabaseClient() as any;
    const profileId = await resolveOwnerProfileId(supabase, params.key);
    const { data, error } = await supabase
      .from('calendar_connections')
      .select('id, provider, provider_account_email, is_active, connected_at, last_sync_at, color_index')
      .eq('profile_id', profileId)
      .eq('is_active', true)
      .order('connected_at', { ascending: false })
      .limit(10);
    if (error) {
      console.error('calendarTools: connections error', error);
      throw internalError('Failed to load calendar connections.');
    }
    const connections = ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      provider: typeof row.provider === 'string' ? row.provider : 'yandex',
      account: typeof row.provider_account_email === 'string' ? row.provider_account_email : null,
      connected_at: typeof row.connected_at === 'string' ? row.connected_at : null,
      last_sync_at: typeof row.last_sync_at === 'string' ? row.last_sync_at : null,
      color_index: typeof row.color_index === 'number' ? row.color_index : null,
    }));
    return {
      success: true,
      connections,
      local_events_supported: true,
      external_events_read_only: true,
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('getCalendarConnectionStatus: unexpected error', error);
    throw internalError('Failed to load calendar connections.');
  }
}

export interface CreateCalendarEventParams {
  key: AgentKeyContext;
  agentName?: string;
  title?: unknown;
  description?: unknown;
  start_at?: unknown;
  end_at?: unknown;
  reminder_minutes_before?: unknown;
  is_all_day?: unknown;
}

export async function createCalendarEvent(
  params: CreateCalendarEventParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    const title = parseTitle(params.title);
    const description = parseDescription(params.description);
    const startAt = parseDateBound(params.start_at, 'start_at');
    const endAt = parseDateBound(params.end_at, 'end_at');
    assertRange(startAt, endAt);
    const reminder =
      params.reminder_minutes_before === undefined ? null : parseReminder(params.reminder_minutes_before);
    const isAllDay = parseAllDay(params.is_all_day, false);
    const supabase = getSupabaseClient() as any;
    const profileId = await resolveOwnerProfileId(supabase, params.key);
    const id = crypto.randomUUID();
    const { data: inserted, error } = await supabase
      .from('calendar_events')
      .insert({
        id,
        profile_id: profileId,
        provider: 'manual',
        remote_event_id: 'local:' + id,
        title,
        description,
        start_at: startAt.toISOString(),
        end_at: endAt.toISOString(),
        is_all_day: isAllDay,
        connection_id: null,
        reminder_minutes_before: reminder,
        recurrence_rule: null,
        recurrence_until: null,
        recurrence_master_id: null,
        participants: null,
        telemost_link: null,
        created_by: profileId,
        updated_by: profileId,
      })
      .select(EVENT_SELECT)
      .single();
    if (error) {
      console.error('calendarTools: create event error', error);
      throw internalError('Failed to create calendar event.');
    }
    return { success: true, event: mapEvent(inserted as Record<string, unknown>) };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('createCalendarEvent: unexpected error', error);
    throw internalError('Failed to create calendar event.');
  }
}

export interface UpdateCalendarEventParams {
  key: AgentKeyContext;
  agentName?: string;
  event_id?: unknown;
  title?: unknown;
  description?: unknown;
  start_at?: unknown;
  end_at?: unknown;
  reminder_minutes_before?: unknown;
  is_all_day?: unknown;
}

export async function updateCalendarEvent(
  params: UpdateCalendarEventParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    if (typeof params.event_id !== 'string' || !params.event_id.trim()) {
      throw invalidParams('event_id is required.');
    }
    const eventId = params.event_id.trim();
    const payload: Record<string, unknown> = {};
    if (params.title !== undefined) payload.title = parseTitle(params.title);
    if (params.description !== undefined) payload.description = parseDescription(params.description);
    const hasStart = params.start_at !== undefined;
    const hasEnd = params.end_at !== undefined;
    const newStart = hasStart ? parseDateBound(params.start_at, 'start_at') : null;
    const newEnd = hasEnd ? parseDateBound(params.end_at, 'end_at') : null;
    if (params.reminder_minutes_before !== undefined) {
      payload.reminder_minutes_before = parseReminder(params.reminder_minutes_before);
    }
    if (params.is_all_day !== undefined) {
      if (typeof params.is_all_day !== 'boolean') throw invalidParams('is_all_day must be a boolean.');
      payload.is_all_day = params.is_all_day;
    }
    if (Object.keys(payload).length === 0 && !hasStart && !hasEnd) {
      throw invalidParams(
        'Provide at least one field to update: title, description, start_at, end_at, reminder_minutes_before or is_all_day.',
      );
    }
    const supabase = getSupabaseClient() as any;
    const profileId = await resolveOwnerProfileId(supabase, params.key);
    const existing = await loadOwnEvent(supabase, profileId, eventId);
    requireLocalEvent(existing, 'edited');
    if (hasStart || hasEnd) {
      const resolvedStart = newStart ?? new Date(String(existing.start_at));
      const resolvedEnd = newEnd ?? new Date(String(existing.end_at));
      assertRange(resolvedStart, resolvedEnd);
      if (newStart) payload.start_at = newStart.toISOString();
      if (newEnd) payload.end_at = newEnd.toISOString();
    }
    payload.updated_by = profileId;
    const { data: updated, error } = await supabase
      .from('calendar_events')
      .update(payload)
      .eq('id', eventId)
      .eq('profile_id', profileId)
      .eq('provider', 'manual')
      .select(EVENT_SELECT)
      .maybeSingle();
    if (error) {
      console.error('calendarTools: update event error', error);
      throw internalError('Failed to update calendar event.');
    }
    if (!updated) throw invalidParams('Event not found.');
    return { success: true, event: mapEvent(updated as Record<string, unknown>) };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('updateCalendarEvent: unexpected error', error);
    throw internalError('Failed to update calendar event.');
  }
}

export interface DeleteCalendarEventParams {
  key: AgentKeyContext;
  agentName?: string;
  event_id?: unknown;
}

export async function deleteCalendarEvent(
  params: DeleteCalendarEventParams,
): Promise<DomainResult<{ event_id: string; deleted: true }>> {
  try {
    if (typeof params.event_id !== 'string' || !params.event_id.trim()) {
      throw invalidParams('event_id is required.');
    }
    const eventId = params.event_id.trim();
    const supabase = getSupabaseClient() as any;
    const profileId = await resolveOwnerProfileId(supabase, params.key);
    const existing = await loadOwnEvent(supabase, profileId, eventId);
    requireLocalEvent(existing, 'deleted');
    const { error } = await supabase
      .from('calendar_events')
      .delete()
      .eq('id', eventId)
      .eq('profile_id', profileId)
      .eq('provider', 'manual');
    if (error) {
      console.error('calendarTools: delete event error', error);
      throw internalError('Failed to delete calendar event.');
    }
    return { success: true, event_id: eventId, deleted: true };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('deleteCalendarEvent: unexpected error', error);
    throw internalError('Failed to delete calendar event.');
  }
}

export interface UpdateCalendarReminderParams {
  key: AgentKeyContext;
  agentName?: string;
  event_id?: unknown;
  reminder_minutes_before?: unknown;
}

export async function updateCalendarReminder(
  params: UpdateCalendarReminderParams,
): Promise<DomainResult<{ event_id: string; reminder_minutes_before: number | null }>> {
  try {
    if (typeof params.event_id !== 'string' || !params.event_id.trim()) {
      throw invalidParams('event_id is required.');
    }
    if (params.reminder_minutes_before === undefined) {
      throw invalidParams('reminder_minutes_before is required (number 0..1440 or null).');
    }
    const reminder = parseReminder(params.reminder_minutes_before);
    const eventId = params.event_id.trim();
    const supabase = getSupabaseClient() as any;
    const profileId = await resolveOwnerProfileId(supabase, params.key);
    const existing = await loadOwnEvent(supabase, profileId, eventId);
    requireLocalEvent(existing, 'updated');
    const { data: updated, error } = await supabase
      .from('calendar_events')
      .update({ reminder_minutes_before: reminder, updated_by: profileId })
      .eq('id', eventId)
      .eq('profile_id', profileId)
      .eq('provider', 'manual')
      .select('id, reminder_minutes_before')
      .maybeSingle();
    if (error) {
      console.error('calendarTools: update reminder error', error);
      throw internalError('Failed to update calendar reminder.');
    }
    if (!updated) throw invalidParams('Event not found.');
    return { success: true, event_id: eventId, reminder_minutes_before: reminder };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('updateCalendarReminder: unexpected error', error);
    throw internalError('Failed to update calendar reminder.');
  }
}
