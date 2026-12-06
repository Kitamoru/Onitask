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

/**
 * Вызов Edge Function calendar-sync.
 *
 * Экспортируется: создание ссылки на созвон (telemost.ts) ходит туда же —
 * OAuth-токен Яндекса расшифровывается только внутри функции (INV-17).
 */
export async function callCalendarSync(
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
 * Прогревает кэш целевого календаря (discovery в Edge Function).
 *
 * Вызывается параллельно с разбором текста события: путь календаря — самая
 * медленная часть записи, и к моменту, когда событие готово, он уже известен.
 * Ничего не создаёт и не меняет в календаре.
 *
 * Никогда не бросает: прогрев — это ускорение. Если он не успел или упал,
 * `create_event` сделает discovery сам, как и раньше.
 */
export async function warmCalendarDiscovery(params: {
  profileId: string;
  connectionId: string;
}): Promise<void> {
  try {
    await callCalendarSync('discover', {
      profile_id: params.profileId,
      provider: 'yandex',
      connection_id: params.connectionId,
    });
  } catch (err) {
    console.warn('[CalendarEvents] discovery warm-up failed:', err);
  }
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

/**
 * Удаляет событие создателя вместе с копиями у участников.
 *
 * Копии лежат в чужих календарях, поэтому удалить их через `delete_event`
 * нельзя: тот требует, чтобы подключение принадлежало вызывающему. Каскад
 * делает Edge Function по связи `source_event_id`, а владение проверяет по
 * исходному событию — чужое событие так удалить нельзя.
 */
export async function deleteCalendarEventCascade(params: {
  profileId: string;
  eventId: string;
}): Promise<DeleteEventResult> {
  const { data, status } = await callCalendarSync('delete_event_cascade', {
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

/**
 * Отображаемое имя профиля — для текста «X добавил вас в событие».
 *
 * При ошибке возвращаем «Коллега»: уведомление участнику важнее точного имени,
 * а без имени оно было бы безличным.
 */
export async function getProfileDisplayName(profileId: string): Promise<string> {
  const { data, error } = await supabase
    .from('profiles')
    .select('display_name')
    .eq('id', profileId)
    .maybeSingle();

  if (error || !data) return 'Коллега';

  const name = (data as { display_name: string | null }).display_name?.trim();
  return name || 'Коллега';
}

/**
 * Помечает созданное событие как копию исходного.
 *
 * Вызывается сразу после создания копии в календаре участника. Ошибка здесь
 * опаснее обычной: событие у участника уже создано, а без связи его нельзя
 * будет удалить вместе с исходником — оно останется в его календаре навсегда.
 * Поэтому результат возвращается, а не глотается.
 */
export async function linkEventCopy(params: {
  copyEventId: string;
  sourceEventId: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { error } = await supabase
    .from('calendar_events')
    .update({ source_event_id: params.sourceEventId })
    .eq('id', params.copyEventId);

  if (error) {
    return { ok: false, error: error.message };
  }

  return { ok: true };
}
