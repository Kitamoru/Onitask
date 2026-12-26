/**
 * Calendar Module API — onitask v0.14.0
 * Клиентские обёртки для календаря. Использует /api/calendar/data endpoint
 * с Telegram initData для аутентификации.
 */

import type {
  CalendarEvent,
  CalendarConnection,
  CalendarProvider,
} from '@/types/calendar';
import type { RecurrenceOption } from '@core/calendarRecurrence';

// ═══════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════

/**
 * Calls /api/calendar/data with the given action and body.
 * Uses Telegram initData for authentication.
 */
async function callCalendarApi(
  action: string,
  body: Record<string, unknown>,
  initData?: string
): Promise<{ success: boolean; data?: unknown; error?: string }> {
  const response = await fetch('/api/calendar/data', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, action, init_data: initData }),
  });

  if (!response.ok) {
    return {
      success: false,
      error: `HTTP ${response.status}`,
    };
  }

  return response.json() as Promise<{
    success: boolean;
    data?: unknown;
    error?: string;
  }>;
}

// ═══════════════════════════════════════════════════════
// Calendar Events CRUD
// ═══════════════════════════════════════════════════════

/**
 * Fetches all calendar events for a profile within a date range.
 */
export async function getCalendarEvents(
  profileId: string,
  options?: {
    initData?: string;
    startDate?: Date;
    endDate?: Date;
    provider?: CalendarProvider;
    limit?: number;
  }
): Promise<{ data: CalendarEvent[] | null; error: string | null }> {
  const { initData, startDate, endDate, provider, limit = 1000 } = options ?? {};

  const result = await callCalendarApi('get_events', {
    profile_id: profileId,
    start_date: startDate?.toISOString(),
    end_date: endDate?.toISOString(),
    provider,
    limit,
  }, initData);

  if (!result.success) {
    return { data: null, error: result.error ?? 'Unknown error' };
  }

  return { data: (result.data ?? []) as CalendarEvent[], error: null };
}

/**
 * Creates or updates a calendar event manually.
 */
export async function upsertCalendarEvent(
  profileId: string,
  eventData: Omit<CalendarEvent, 'id' | 'profile_id' | 'created_at' | 'updated_at'>,
  initData?: string
): Promise<{ data: CalendarEvent | null; error: string | null }> {
  const result = await callCalendarApi('upsert_event', {
    profile_id: profileId,
    event_data: eventData,
  }, initData);

  if (!result.success) {
    return { data: null, error: result.error ?? 'Unknown error' };
  }

  return { data: result.data as CalendarEvent | null, error: null };
}

/**
 * Deletes a calendar event.
 */
export async function deleteCalendarEvent(
  eventId: string,
  initData?: string
): Promise<{ error: string | null }> {
  const result = await callCalendarApi('delete_event', { event_id: eventId }, initData);

  if (!result.success) {
    return { error: result.error ?? 'Unknown error' };
  }

  return { error: null };
}

// ═══════════════════════════════════════════════════════
// Calendar Connections (OAuth)
// ═══════════════════════════════════════════════════════

/**
 * Fetches all active calendar connections for a profile.
 */
export async function getCalendarConnections(
  profileId: string,
  initData?: string
): Promise<{ data: CalendarConnection[] | null; error: string | null }> {
  // Returning an empty array with no error here used to render the "not
  // connected" empty state, hiding the real cause (missing profile/auth).
  if (!profileId || profileId.trim() === '') {
    return { data: null, error: 'missing_profile_id' };
  }

  const result = await callCalendarApi('get_connections', { profile_id: profileId }, initData);

  if (!result.success) {
    return { data: null, error: result.error ?? 'Unknown error' };
  }

  return { data: (result.data ?? []) as CalendarConnection[], error: null };
}

// ═══════════════════════════════════════════════════════
// Reminder Settings
// ═══════════════════════════════════════════════════════

/**
 * Updates reminder_minutes_before for a calendar event.
 */
export async function updateReminderSettings(
  eventId: string,
  reminderMinutes: number | null,
  initData?: string
): Promise<{ success: boolean; error: string | null }> {
  const result = await callCalendarApi('update_reminder', {
    event_id: eventId,
    reminder_minutes: reminderMinutes,
  }, initData);

  if (!result.success) {
    return { success: false, error: result.error ?? 'Unknown error' };
  }

  return { success: true, error: null };
}

/**
 * 191: выбирает вариант повторения события/серии:
 * none | daily | weekly | biweekly. Выключение на вхождении оставляет его,
 * остальные вхождения серии удаляются.
 */
export async function setEventRecurrence(
  eventId: string,
  option: RecurrenceOption,
  initData?: string
): Promise<{ success: boolean; error: string | null }> {
  const result = await callCalendarApi('set_recurrence', { event_id: eventId, option }, initData);

  if (!result.success) {
    return { success: false, error: result.error ?? 'Unknown error' };
  }

  return { success: true, error: null };
}

// ═══════════════════════════════════════════════════════
// CalDAV app password (CAL-08)
// ═══════════════════════════════════════════════════════

/**
 * Stores the Yandex app password required by CalDAV.
 *
 * Yandex CalDAV only accepts HTTP Basic (login + app password) — the OAuth
 * token cannot read a calendar (verified 2026-09-26). The password is sent to
 * our server, encrypted there with AES-256-GCM, and never returned.
 */
export async function setCalDavPassword(
  password: string,
  connectionId: string,
  initData?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const response = await fetch('/api/calendar/set-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'yandex',
        connection_id: connectionId,
        caldav_password: password,
        init_data: initData,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.success) {
      return { success: false, error: data.error || `HTTP ${response.status}` };
    }

    return { success: true };
  } catch {
    return { success: false, error: 'network_error' };
  }
}

// ═══════════════════════════════════════════════════════
// Sync & Disconnect (Edge Functions fallback)
// ═══════════════════════════════════════════════════════

export interface SyncCalendarParams {
  profile_id: string;
  provider: CalendarProvider;
  action?: 'sync' | 'connect' | 'disconnect';
  code?: string;
  /** Which account to act on. Several of the same provider can exist, so the
   * action is addressed by id rather than by (profile, provider). */
  connection_id?: string;
}

/**
 * Syncs calendar via our server proxy to avoid CORS issues with direct Edge Function calls.
 */
export async function syncCalendar(
  params: SyncCalendarParams,
  initData?: string
): Promise<Record<string, unknown>> {
  console.log('[calendar/syncCalendar] START', {
    profile_id: params.profile_id,
    provider: params.provider,
    action: params.action,
    hasInitData: !!initData,
    initDataLength: initData?.length,
    initDataPreview: initData ? initData.substring(0, 50) + '...' : '(none)',
  });

  const payload = {
    ...params,
    init_data: initData,
  };

  console.log('[calendar/syncCalendar] Sending payload:', JSON.stringify(payload).substring(0, 200));

  try {
    const response = await fetch('/api/calendar/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    console.log('[calendar/syncCalendar] Response status:', response.status);

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[calendar/syncCalendar] Error response:', errorData);
      throw new Error(errorData.error || `Sync failed: ${response.status}`);
    }

    const data = await response.json();
    console.log('[calendar/syncCalendar] Success data:', data);
    return data.data ?? data;
  } catch (err) {
    console.error('[calendar/syncCalendar] Exception:', err);
    throw err;
  }
}

/**
 * Disconnects a calendar account.
 */
export async function disconnectCalendar(
  connectionId: string,
  profileId: string,
  provider: CalendarProvider,
  initData?: string
): Promise<{ success: boolean; error: string | null; deletedEvents: number }> {
  try {
    const result = await syncCalendar(
      { profile_id: profileId, provider, action: 'disconnect', connection_id: connectionId },
      initData,
    );
    const deletedEvents = Number((result as { deleted_events?: number }).deleted_events ?? 0);
    return { success: true, error: null, deletedEvents };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Disconnect failed',
      deletedEvents: 0,
    };
  }
}
