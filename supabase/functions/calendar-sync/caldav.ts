// supabase/functions/calendar-sync/caldav.ts — поиск календарей и запись в них.
//
// ЧТЕНИЕ (syncYandex в index.ts) и ЗАПИСЬ (этот файл) ходят к Яндексу
// разными путями: чтение уже отлажено на живом сервере (см. комментарии
// в index.ts) и не проверяется из тест-раннера, поэтому его копия не трогается.
// Здесь — собственная копия discovery для записи. Если Яндекс поменяет разбор
// home-set, править нужно оба места.

import { parseVEvents } from './ical.ts';

export const CALDAV_HOST = 'https://caldav.yandex.ru';

export interface CalDavCalendar {
  /** Путь коллекции, например /calendars/user/events-12345/ */
  href: string;
  /** Отображаемое имя, если сервер его вернул. */
  displayName: string | null;
}

const ROOT_PROPFIND =
  '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>';

const PRINCIPAL_PROPFIND =
  '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-home-set/></D:prop></D:propfind>';

const HOME_SET_PROPFIND =
  '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:displayname/></D:prop></D:propfind>';

/**
 * Разбирает multistatus: каждый <D:response> даёт href и displayname.
 *
 * href и displayname читаются ВМЕСТЕ, по одному response: глобальный поиск
 * href'ов по всему XML (как в read-пути) не даёт понять, какому календарю
 * принадлежит имя — а выбрать календарь по имени и нужно.
 */
function parseResponses(xml: string): CalDavCalendar[] {
  const blocks = xml.split(/<(?:\w+:)?response[\s>]/).slice(1);
  const calendars: CalDavCalendar[] = [];

  for (const block of blocks) {
    const href = block.match(
      /<(?:\w+:)?href(?:\s[^>]*)?>([^<]+)<\/(?:\w+:)?href>/
    )?.[1]?.trim();
    if (!href) continue;

    const displayName = block.match(
      /<(?:\w+:)?displayname(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?displayname>/
    )?.[1]?.trim();

    calendars.push({ href, displayName: displayName || null });
  }

  return calendars;
}

/** href из вложенного элемента (например current-user-principal внутри response). */
function innerHref(xml: string, tag: string): string | null {
  const match = new RegExp(
    `<[^>]*${tag}[^>]*>\\s*<(?:\\w+:)?href(?:\\s[^>]*)?>([^<]+)<\\/(?:\\w+:)?href>`
  ).exec(xml);
  return match?.[1]?.trim() ?? null;
}

/**
 * Находит коллекции календарей аккаунта (home set).
 *
 * Путь тот же, что и в read-пути: корень → principal → home set.
 */
export async function discoverCalendars(
  authHeader: string
): Promise<
  | { ok: true; calendars: CalDavCalendar[] }
  | { ok: false; error: string }
> {
  const rootRes = await fetch(`${CALDAV_HOST}/`, {
    method: 'PROPFIND',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/xml; charset=utf-8',
      Depth: '0',
    },
    body: ROOT_PROPFIND,
  });
  if (!rootRes.ok) {
    return {
      ok: false,
      error:
        rootRes.status === 401
          ? 'caldav_auth_failed_401'
          : `caldav_discovery_failed_${rootRes.status}`,
    };
  }

  const rootXml = await rootRes.text();
  const principalHref = innerHref(rootXml, 'current-user-principal');
  if (!principalHref) {
    return { ok: false, error: 'caldav_principal_not_found' };
  }
  const principalUrl = principalHref.startsWith('http')
    ? principalHref
    : `${CALDAV_HOST}${principalHref}`;

  const principalRes = await fetch(principalUrl, {
    method: 'PROPFIND',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/xml; charset=utf-8',
      Depth: '0',
    },
    body: PRINCIPAL_PROPFIND,
  });
  if (!principalRes.ok) {
    return {
      ok: false,
      error:
        principalRes.status === 401
          ? 'caldav_auth_failed_401'
          : `caldav_principal_failed_${principalRes.status}`,
    };
  }

  const principalXml = await principalRes.text();
  const homeHref = innerHref(principalXml, 'calendar-home-set');
  if (!homeHref) {
    return { ok: false, error: 'caldav_calendar_home_not_found' };
  }
  const homeUrl = homeHref.startsWith('http')
    ? homeHref
    : `${CALDAV_HOST}${homeHref}`;

  const listRes = await fetch(homeUrl, {
    method: 'PROPFIND',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/xml; charset=utf-8',
      Depth: '1',
    },
    body: HOME_SET_PROPFIND,
  });
  if (!listRes.ok) {
    return { ok: false, error: `caldav_list_failed_${listRes.status}` };
  }

  const listXml = await listRes.text();
  const homePath = new URL(homeUrl).pathname;
  const calendars = parseResponses(listXml).filter(
    (c) =>
      c.href !== homePath &&
      !/\/(inbox|outbox)\/?$/.test(c.href) &&
      c.href.endsWith('/')
  );

  if (calendars.length === 0) {
    return { ok: false, error: 'caldav_no_calendars' };
  }
  return { ok: true, calendars };
}

/**
 * Выбирает календарь для записи.
 *
 * Приоритет: «Мои события» (личный календарь Яндекса) → календарь с
 * events- в пути → первый доступный. Списки задач (todos-*) для событий
 * не годятся, поэтому они в конец.
 */
export function pickTargetCalendar(
  calendars: CalDavCalendar[]
): CalDavCalendar | null {
  if (calendars.length === 0) return null;

  const personal = calendars.find((c) =>
    /мои события|my events|основной|default/i.test(c.displayName ?? '')
  );
  if (personal) return personal;

  const eventsLike = calendars.find((c) => /\/events-[^/]*\/?$/.test(c.href));
  if (eventsLike) return eventsLike;

  const notTodo = calendars.find(
    (c) =>
      !/todo|задач/i.test(c.displayName ?? '') && !/\/todos-/.test(c.href)
  );
  return notTodo ?? calendars[0];
}

/** Полный URL ресурса внутри коллекции. */
export function eventResourceUrl(
  calendar: CalDavCalendar,
  resourceName: string
): string {
  const base = calendar.href.startsWith('http')
    ? calendar.href
    : `${CALDAV_HOST}${calendar.href}`;
  return `${base}${resourceName}`;
}

/**
 * Создаёт событие в календаре (CalDAV PUT).
 *
 * Имя ресурса и UID события — одно и то же: тело .ics пишет UID, а сервер
 * может переименовать файл; последующий sync читает UID из ТЕЛА, поэтому
 * локальный remote_event_id всегда совпадает с тем, что вернёт Яндекс.
 */
export async function putCalendarEvent(
  authHeader: string,
  calendar: CalDavCalendar,
  resourceName: string,
  ics: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const res = await fetch(eventResourceUrl(calendar, resourceName), {
    method: 'PUT',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'text/calendar; charset=utf-8',
      // Создание, а не перезапись: без этого заголовка PUT перезаписал бы
      // чужое событие с тем же именем.
      'If-None-Match': '*',
    },
    body: ics,
  });

  if (res.ok) return { ok: true };

  if (res.status === 401) {
    return { ok: false, error: 'caldav_auth_failed_401' };
  }
  if (res.status === 412) {
    return { ok: false, error: 'caldav_resource_exists' };
  }
  return { ok: false, error: `caldav_put_failed_${res.status}` };
}

/**
 * Удаляет событие из календаря (CalDAV DELETE).
 *
 * 404 — события там уже нет: для пользователя это тот же результат, что
 * успешное удаление.
 */
export async function deleteCalendarEvent(
  authHeader: string,
  calendar: CalDavCalendar,
  resourceName: string
): Promise<{ ok: true; missing?: boolean } | { ok: false; error: string }> {
  const res = await fetch(eventResourceUrl(calendar, resourceName), {
    method: 'DELETE',
    headers: { Authorization: authHeader },
  });

  if (res.ok) return { ok: true };
  if (res.status === 404) return { ok: true, missing: true };
  if (res.status === 401) return { ok: false, error: 'caldav_auth_failed_401' };
  return { ok: false, error: `caldav_delete_failed_${res.status}` };
}

/**
 * Ищет файл события по UID из ТЕЛА .ics.
 *
 * Имя файла на сервере Яндекс не обязан совпадать с UID: сервер вправе
 * переименовать ресурс. Удалять по имени файла тогда нельзя — событие
 * останется в календаре и вернется при следующем sync. Поэтому ищем по UID,
 * который лежит в теле каждого .ics.
 */
export async function findEventResourceByUid(
  authHeader: string,
  calendar: CalDavCalendar,
  uid: string
): Promise<string | null> {
  const listRes = await fetch(
    calendar.href.startsWith('http')
      ? calendar.href
      : `${CALDAV_HOST}${calendar.href}`,
    {
      method: 'PROPFIND',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        Depth: '1',
      },
      body:
        '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:getcontenttype/></D:prop></D:propfind>',
    }
  );
  if (!listRes.ok) return null;

  const listXml = await listRes.text();
  const hrefs = [
    ...listXml.matchAll(/<(?:\w+:)?href(?:\s[^>]*)?>([^<]+)<\/(?:\w+:)?href>/g),
  ]
    .map((m) => m[1].trim())
    .filter((h) => h.endsWith('.ics'));

  for (const href of hrefs) {
    const url = href.startsWith('http') ? href : `${CALDAV_HOST}${href}`;
    const res = await fetch(url, { headers: { Authorization: authHeader } });
    if (!res.ok) continue;
    const body = await res.text();
    for (const event of parseVEvents(body)) {
      if (event.uid === uid) return href;
    }
  }

  return null;
}
