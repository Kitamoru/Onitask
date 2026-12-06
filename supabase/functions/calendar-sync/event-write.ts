// supabase/functions/calendar-sync/event-write.ts — запись и удаление событий
// в календаре провайдера (Яндекс CalDAV).
//
// Разделено с index.ts, потому что index.ts — это разбор запроса и маршрутизация
// действий, а здесь логика самого события. Модуль не импортирует ничего из
// npm: только ical.ts и caldav.ts, поэтому его можно прогнать в vitest.

import { buildVCalendar } from './ical.ts';
import {
  discoverCalendars,
  pickTargetCalendar,
  putCalendarEvent,
  deleteCalendarEvent,
  findEventResourceByUid,
  resourceContainsUid,
} from './caldav.ts';

export interface ProviderEventInput {
  title: string;
  /** Готовое описание события (уже с участниками и ссылкой на созвон). */
  description: string | null;
  /** ISO-инстанты. */
  startAt: string;
  endAt: string;
  reminderMinutesBefore: number | null;
  /** Участники — сохраняются локально, в календарь провайдера уходят строками описания. */
  participants: Array<{ name: string; telegram_id?: number; email?: string }>;
  telemostLink: string | null;
}

export interface ProviderEventResult {
  /** Локальный id строки в calendar_events — по нему работает deep link. */
  eventId: string;
  /** UID, под которым событие лежит у провайдера. */
  remoteEventId: string;
  /** Название аккаунта, куда записали. */
  calendarName: string | null;
}

export interface ProviderDeleteResult {
  deleted: boolean;
  /** События уже не было у провайдера — для пользователя это тот же успех. */
  missing?: boolean;
}

/** UID события: уникален во времени и узнаваем при разборе .ics. */
function buildUid(): string {
  return `${crypto.randomUUID()}@onitask`;
}

/**
 * Ключ авторизации CalDAV.
 *
 * Яндекс принимает только HTTP Basic (логин + app password) — OAuth-токен
 * для CalDAV не работает (проверено на живом сервере 2026-09-26).
 */
function buildAuthHeader(login: string, caldavPassword: string): string {
  return `Basic ${btoa(`${login}:${caldavPassword}`)}`;
}

/**
 * Пишет событие в календарь провайдера и сохраняет локальное зеркало.
 *
 * Порядок важен: сначала Яндекс, потом локальная строка. Если провайдер
 * отказал, локальной строки нет — пользователь не увидит событие, которого
 * на самом деле нигде нет. Обратный порядок дал бы «событие в приложении,
 * которого нет в календаре».
 */
export async function createProviderEvent(
  supabase: {
    from: (table: string) => any;
  },
  args: {
    profileId: string;
    connectionId: string;
    provider: 'yandex';
    login: string;
    caldavPassword: string;
    event: ProviderEventInput;
  }
): Promise<
  | { ok: true; result: ProviderEventResult }
  | { ok: false; error: string; hint?: string }
> {
  const { profileId, connectionId, login, caldavPassword, event } = args;
  const authHeader = buildAuthHeader(login, caldavPassword);

  const discovered = await discoverCalendars(authHeader);
  if (!discovered.ok) {
    return { ok: false, error: discovered.error };
  }

  const target = pickTargetCalendar(discovered.calendars);
  if (!target) {
    return { ok: false, error: 'caldav_no_target_calendar' };
  }

  const uid = buildUid();
  const ics = buildVCalendar({
    uid,
    title: event.title,
    description: event.description,
    startAt: event.startAt,
    endAt: event.endAt,
  });

  const resourceName = `${uid}.ics`;
  const put = await putCalendarEvent(authHeader, target, resourceName, ics);
  if (!put.ok) {
    return { ok: false, error: put.error };
  }

  // Локальное зеркало: провайдер — источник правды, поэтому provider и
  // remote_event_id соответствуют тому, что лежит в Яндексе. Следующий sync
  // обновит эту же строку, а не создаст дубль.
  const { data: inserted, error: insertError } = await supabase
    .from('calendar_events')
    .insert({
      profile_id: profileId,
      // connection_id — единственный способ найти аккаунт при удалении:
      // без него в строке не осталось бы следа, чей это календарь.
      connection_id: connectionId,
      provider: 'yandex',
      remote_event_id: uid,
      title: event.title,
      description: event.description,
      start_at: event.startAt,
      end_at: event.endAt,
      is_all_day: false,
      reminder_minutes_before: event.reminderMinutesBefore,
      source_synced_at: new Date().toISOString(),
      created_by: profileId,
      updated_by: profileId,
    })
    .select('id')
    .single();

  if (insertError || !inserted) {
    return {
      ok: false,
      error: 'event_mirror_insert_failed',
      hint: insertError?.message,
    };
  }

  const eventId = (inserted as { id: string }).id;

  // Участники и ссылка на созвон лежат в колонках из миграции 145. Если она
  // ещё не применена, запись события не должна из-за этого падать: событие у
  // провайдера уже создано, поэтому сбой здесь — не повод отменять создание.
  await saveEventMetadata(supabase, eventId, event);

  return {
    ok: true,
    result: {
      eventId,
      remoteEventId: uid,
      calendarName: target.displayName,
    },
  };
}

/**
 * Дописывает метаданные события (участники, ссылка на созвон).
 *
 * Отдельный UPDATE, а не часть INSERT: колонки появились в миграции 145, и
 * пока её нет в базе, INSERT с ними упал бы целиком — вместе с событием,
 * которое уже лежит в календаре провайдера.
 */
async function saveEventMetadata(
  supabase: { from: (table: string) => any },
  eventId: string,
  event: ProviderEventInput
): Promise<void> {
  const patch: Record<string, unknown> = {};
  if (event.participants.length > 0) patch.participants = event.participants;
  if (event.telemostLink) patch.telemost_link = event.telemostLink;
  if (Object.keys(patch).length === 0) return;

  const { error } = await supabase
    .from('calendar_events')
    .update(patch)
    .eq('id', eventId);

  if (error) {
    // Колонок может не быть (миграция 145 не применена) — это не мешает
    // пользователю, событие уже создано.
    console.warn('calendar_sync: event metadata not saved:', error.message);
  }
}

/**
 * Удаляет событие у провайдера.
 *
 * Сначала пробуем быстрый путь: наши события лежат под именем `${uid}.ics`,
 * поэтому достаточно одного GET с проверкой тела и одного DELETE — без
 * перебора всего календаря. Если файла нет, в теле чужой UID или сеть
 * подвела, падаем на полный поиск по UID: имя ресурса Яндекс вправе
 * переименовать, и удаление по имени оставило бы событие в календаре — оно
 * вернулось бы при следующем sync.
 */
export async function deleteProviderEvent(
  supabase: { from: (table: string) => any },
  args: {
    login: string;
    caldavPassword: string;
    remoteEventId: string;
  }
): Promise<
  | { ok: true; result: ProviderDeleteResult }
  | { ok: false; error: string }
> {
  const { login, caldavPassword, remoteEventId } = args;
  const authHeader = buildAuthHeader(login, caldavPassword);

  const discovered = await discoverCalendars(authHeader);
  if (!discovered.ok) {
    return { ok: false, error: discovered.error };
  }

  const target = pickTargetCalendar(discovered.calendars);
  if (!target) {
    return { ok: false, error: 'caldav_no_target_calendar' };
  }

  const directName = `${remoteEventId}.ics`;
  const direct = await resourceContainsUid(
    authHeader,
    target,
    directName,
    remoteEventId
  );

  if (direct === 'match') {
    const deletedDirect = await deleteCalendarEvent(
      authHeader,
      target,
      directName
    );
    if (!deletedDirect.ok) {
      return { ok: false, error: deletedDirect.error };
    }
    return {
      ok: true,
      result: { deleted: true, missing: deletedDirect.missing },
    };
  }

  const found = await findEventResourceByUid(authHeader, target, remoteEventId);
  if (!found.ok) {
    // Проверить не смогли (сеть, таймаут, список календаря не отдался):
    // локальную строку удалять нельзя, иначе событие исчезнет из приложения,
    // но останется в календаре.
    return { ok: false, error: found.error };
  }

  if (!found.href) {
    // У провайдера события уже нет — удалять нечего, но локальную строку
    // убрать надо, иначе она останется висеть в приложении.
    return { ok: true, result: { deleted: true, missing: true } };
  }

  const resourceName = found.href.split('/').pop() || directName;
  const deleted = await deleteCalendarEvent(authHeader, target, resourceName);
  if (!deleted.ok) {
    return { ok: false, error: deleted.error };
  }

  return { ok: true, result: { deleted: true, missing: deleted.missing } };
}
