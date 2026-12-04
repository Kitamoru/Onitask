// src/lib/bot/calendarEvents.ts — работа с календарём из бота.
//
// Запись в календарь идёт через Edge Function calendar-sync: пароль CalDAV
// хранится зашифрованным (INV-17) и расшифровывается только там. Бот сюда
// ходит сервер-в-сервер по service-ключу — пароль в приложение не попадает.

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export interface CalendarConnectionRef {
  id: string;
  provider: string;
  /** Логин календаря — для показа в подтверждении. */
  account: string;
}

/**
 * Активное подключение календаря пользователя.
 *
 * У пользователя бывает несколько аккаунтов Яндекса (миграция 129). Бот берёт
 * последний подключённый: выбрать другой аккаунт из Telegram нельзя, а
 * спрашивать об этом — лишний шаг ради события.
 */
export async function findActiveCalendarConnection(
  profileId: string
): Promise<CalendarConnectionRef | null> {
  const { data, error } = await supabase
    .from('calendar_connections')
    .select('id, provider, provider_account_email, connected_at')
    .eq('profile_id', profileId)
    .eq('is_active', true)
    .order('connected_at', { ascending: false })
    .limit(1);

  if (error || !data || data.length === 0) return null;

  const row = data[0] as {
    id: string;
    provider: string;
    provider_account_email: string;
  };
  return {
    id: row.id,
    provider: row.provider,
    account: row.provider_account_email,
  };
}

export interface CalendarEventPayload {
  title: string;
  description: string | null;
  start_at: string;
  end_at: string;
  reminder_minutes_before: number | null;
  participants: Array<{ name: string; telegram_id?: number; email?: string }>;
  telemost_link: string | null;
}

export type CreateEventResult =
  | { ok: true; event_id: string }
  | { ok: false; error: string; hint?: string };

export type DeleteEventResult = { ok: true } | { ok: false; error: string; hint?: string };

async function callCalendarSync(
  action: string,
  body: Record<string, unknown>
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/calendar-sync`;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${serviceKey}`,
    },
    body: JSON.stringify({ action, ...body }),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, data };
}

/**
 * Создаёт событие в подключённом календаре.
 *
 * Возвращает id локальной строки — по нему работает deep link «Посмотреть
 * в приложении».
 */
export async function createCalendarEvent(params: {
  profileId: string;
  connectionId: string;
  event: CalendarEventPayload;
}): Promise<CreateEventResult> {
  const { data, status } = await callCalendarSync('create_event', {
    profile_id: params.profileId,
    provider: 'yandex',
    connection_id: params.connectionId,
    event: params.event,
  });

  if (!status || status >= 400 || !data || !data.event_id) {
    return {
      ok: false,
      error: String(data?.error ?? 'calendar_event_create_failed'),
      hint: data?.hint ? String(data.hint) : undefined,
    };
  }

  return { ok: true, event_id: String(data.event_id) };
}

/** Удаляет событие из календаря провайдера и локальное зеркало. */
export async function deleteCalendarEvent(params: {
  profileId: string;
  eventId: string;
}): Promise<DeleteEventResult> {
  const { data, status } = await callCalendarSync('delete_event', {
    profile_id: params.profileId,
    provider: 'yandex',
    event_id: params.eventId,
  });

  if (status >= 400 || !data?.ok) {
    return {
      ok: false,
      error: String(data?.error ?? 'calendar_event_delete_failed'),
      hint: data?.hint ? String(data.hint) : undefined,
    };
  }

  return { ok: true };
}
