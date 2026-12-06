/**
 * Поведенческие тесты удаления события у провайдера (Яндекс CalDAV).
 *
 * Что здесь ловится и почему это важно:
 *  - раньше удаление искало файл события последовательным перебором ВСЕХ .ics
 *    календаря, поэтому кнопка «Удалить событие» отвечала секунды, и задержка
 *    росла вместе с календарём. Тесты фиксируют быстрый путь (GET + DELETE по
 *    имени `${uid}.ics`) и параллельный обход для остальных случаев;
 *  - сетевой сбой или таймаут раньше выглядели как «события у провайдера уже
 *    нет», и локальная строка удалялась, хотя событие оставалось в календаре.
 *    Тесты требуют явной ошибки в этом случае.
 *
 * Проверки сделаны на реальных вызовах функций с подменённым fetch, а не на
 * поиске подстрок в исходниках.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  CALDAV_HOST,
  CALDAV_SCAN_CONCURRENCY,
  findEventResourceByUid,
  resourceContainsUid,
  type CalDavCalendar,
} from '../../supabase/functions/calendar-sync/caldav';
import { deleteProviderEvent } from '../../supabase/functions/calendar-sync/event-write';

const CALENDAR: CalDavCalendar = {
  href: '/calendars/user/events-1/',
  displayName: 'Мои события',
};

const UID = 'a1b2c3d4-0000-4000-8000-000000000001@onitask';
const OTHER_UID = 'ffffffff-0000-4000-8000-0000000000ff@onitask';

function ics(uid: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//onitask//test//RU',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTART:20261205T140000Z',
    'DTEND:20261205T150000Z',
    'SUMMARY:Тестовое событие',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

function multistatus(entries: Array<{ href: string; displayName?: string }>): string {
  const responses = entries
    .map((entry) => {
      const name = entry.displayName
        ? `<D:displayname>${entry.displayName}</D:displayname>`
        : '';
      return `<D:response><D:href>${entry.href}</D:href><D:propstat><D:prop>${name}</D:prop></D:propstat></D:response>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="utf-8" ?><D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
}

const ROOT_XML = multistatus([{ href: '/calendars/user/' }]).replace(
  '</D:prop></D:propstat>',
  '</D:prop><D:prop><D:current-user-principal><D:href>/principals/user/</D:href></D:current-user-principal></D:prop></D:propstat>'
);

const PRINCIPAL_XML = multistatus([{ href: '/principals/user/' }]).replace(
  '</D:prop></D:propstat>',
  '</D:prop><D:prop><C:calendar-home-set xmlns:C="urn:ietf:params:xml:ns:caldav"><D:href>/calendars/user/</D:href></C:calendar-home-set></D:prop></D:propstat>'
);

const HOME_XML = multistatus([
  { href: '/calendars/user/' },
  { href: CALENDAR.href, displayName: 'Мои события' },
]);

interface Call {
  url: string;
  method: string;
}

type Handler = (url: string, method: string) => Response | Promise<Response>;

function installFetch(handler: Handler): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      return handler(url, method);
    })
  );
  return calls;
}

/** Ответы discovery: корень → principal → home set. */
function discoveryResponse(url: string): Response | null {
  if (url === `${CALDAV_HOST}/`) return new Response(ROOT_XML, { status: 207 });
  if (url === `${CALDAV_HOST}/principals/user/`) {
    return new Response(PRINCIPAL_XML, { status: 207 });
  }
  if (url === `${CALDAV_HOST}/calendars/user/`) {
    return new Response(HOME_XML, { status: 207 });
  }
  return null;
}

function directUrl(uid: string): string {
  return `${CALDAV_HOST}${CALENDAR.href}${uid}.ics`;
}

function resourceUrl(name: string): string {
  return `${CALDAV_HOST}${CALENDAR.href}${name}`;
}

function networkError(name: 'AbortError' | 'TimeoutError'): Error {
  const err = new Error(name === 'TimeoutError' ? 'timed out' : 'socket hang up');
  (err as { name?: string }).name = name;
  return err;
}

const SUPABASE_STUB = { from: () => ({}) };
const CREDS = { login: 'user@yandex.ru', caldavPassword: 'pw' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resourceContainsUid', () => {
  it('match: в теле лежит нужный UID', async () => {
    installFetch(() => new Response(ics(UID), { status: 200 }));
    await expect(
      resourceContainsUid('Basic x', CALENDAR, `${UID}.ics`, UID)
    ).resolves.toBe('match');
  });

  it('mismatch: файл есть, но UID чужой', async () => {
    installFetch(() => new Response(ics(OTHER_UID), { status: 200 }));
    await expect(
      resourceContainsUid('Basic x', CALENDAR, `${UID}.ics`, UID)
    ).resolves.toBe('mismatch');
  });

  it('absent: 404', async () => {
    installFetch(() => new Response('', { status: 404 }));
    await expect(
      resourceContainsUid('Basic x', CALENDAR, `${UID}.ics`, UID)
    ).resolves.toBe('absent');
  });

  it('unknown: сеть отвалилась — проверить не смогли', async () => {
    installFetch(() => {
      throw networkError('AbortError');
    });
    await expect(
      resourceContainsUid('Basic x', CALENDAR, `${UID}.ics`, UID)
    ).resolves.toBe('unknown');
  });
});

describe('deleteProviderEvent — быстрый путь', () => {
  it('удаляет наше событие одним GET и одним DELETE, без перебора календаря', async () => {
    const calls = installFetch((url, method) => {
      const discovered = discoveryResponse(url);
      if (discovered) return discovered;
      if (url === directUrl(UID) && method === 'GET') {
        return new Response(ics(UID), { status: 200 });
      }
      if (url === directUrl(UID) && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });

    const result = await deleteProviderEvent(SUPABASE_STUB, {
      ...CREDS,
      remoteEventId: UID,
    });

    expect(result.ok).toBe(true);
    expect(
      calls.filter(
        (c) => c.method === 'PROPFIND' && c.url === `${CALDAV_HOST}${CALENDAR.href}`
      )
    ).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      { url: directUrl(UID), method: 'DELETE' },
    ]);
  });
});

describe('deleteProviderEvent — фолбэк на поиск по UID', () => {
  const renamed = 'yandex-generated-name.ics';

  it('404 на быстром пути: находит переименованный ресурс и удаляет его', async () => {
    const calls = installFetch((url, method) => {
      const discovered = discoveryResponse(url);
      if (discovered) return discovered;
      if (url === directUrl(UID) && method === 'GET') {
        return new Response('', { status: 404 });
      }
      if (url === `${CALDAV_HOST}${CALENDAR.href}` && method === 'PROPFIND') {
        return new Response(
          multistatus([
            { href: `${CALENDAR.href}other.ics` },
            { href: `${CALENDAR.href}${renamed}` },
          ]),
          { status: 207 }
        );
      }
      if (url === resourceUrl('other.ics') && method === 'GET') {
        return new Response(ics(OTHER_UID), { status: 200 });
      }
      if (url === resourceUrl(renamed) && method === 'GET') {
        return new Response(ics(UID), { status: 200 });
      }
      if (url === resourceUrl(renamed) && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });

    const result = await deleteProviderEvent(SUPABASE_STUB, {
      ...CREDS,
      remoteEventId: UID,
    });

    expect(result.ok).toBe(true);
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      { url: resourceUrl(renamed), method: 'DELETE' },
    ]);
  });

  it('чужой UID под нашим именем: чужое событие не удаляется', async () => {
    const calls = installFetch((url, method) => {
      const discovered = discoveryResponse(url);
      if (discovered) return discovered;
      if (url === directUrl(UID) && method === 'GET') {
        return new Response(ics(OTHER_UID), { status: 200 });
      }
      if (url === `${CALDAV_HOST}${CALENDAR.href}` && method === 'PROPFIND') {
        return new Response(multistatus([{ href: `${CALENDAR.href}${renamed}` }]), {
          status: 207,
        });
      }
      if (url === resourceUrl(renamed) && method === 'GET') {
        return new Response(ics(UID), { status: 200 });
      }
      if (url === resourceUrl(renamed) && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });

    const result = await deleteProviderEvent(SUPABASE_STUB, {
      ...CREDS,
      remoteEventId: UID,
    });

    expect(result.ok).toBe(true);
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      { url: resourceUrl(renamed), method: 'DELETE' },
    ]);
  });

  it('события нет ни под своим именем, ни в календаре: missing, а не ошибка', async () => {
    installFetch((url, method) => {
      const discovered = discoveryResponse(url);
      if (discovered) return discovered;
      if (url === directUrl(UID) && method === 'GET') {
        return new Response('', { status: 404 });
      }
      if (url === `${CALDAV_HOST}${CALENDAR.href}` && method === 'PROPFIND') {
        return new Response(multistatus([{ href: `${CALENDAR.href}other.ics` }]), {
          status: 207,
        });
      }
      if (url === resourceUrl('other.ics') && method === 'GET') {
        return new Response(ics(OTHER_UID), { status: 200 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });

    await expect(
      deleteProviderEvent(SUPABASE_STUB, { ...CREDS, remoteEventId: UID })
    ).resolves.toEqual({ ok: true, result: { deleted: true, missing: true } });
  });
});

describe('deleteProviderEvent — сбои сети не должны выглядеть как «события нет»', () => {
  it('таймаут на discovery: ошибка, локальная строка остаётся', async () => {
    installFetch(() => {
      throw networkError('TimeoutError');
    });

    await expect(
      deleteProviderEvent(SUPABASE_STUB, { ...CREDS, remoteEventId: UID })
    ).resolves.toEqual({ ok: false, error: 'caldav_timeout' });
  });

  it('обрыв сети при обходе календаря: ошибка, а не missing', async () => {
    installFetch((url, method) => {
      const discovered = discoveryResponse(url);
      if (discovered) return discovered;
      if (url === directUrl(UID) && method === 'GET') {
        return new Response('', { status: 404 });
      }
      if (url === `${CALDAV_HOST}${CALENDAR.href}` && method === 'PROPFIND') {
        return new Response(multistatus([{ href: `${CALENDAR.href}broken.ics` }]), {
          status: 207,
        });
      }
      throw networkError('AbortError');
    });

    await expect(
      deleteProviderEvent(SUPABASE_STUB, { ...CREDS, remoteEventId: UID })
    ).resolves.toEqual({ ok: false, error: 'caldav_scan_failed' });
  });
});

describe('findEventResourceByUid — параллельный обход', () => {
  it('читает тела одновременно, но не больше лимита', async () => {
    const total = 12;
    let inFlight = 0;
    let maxInFlight = 0;
    let gets = 0;

    installFetch(async (url, method) => {
      if (method === 'PROPFIND') {
        return new Response(
          multistatus(
            Array.from({ length: total }, (_, i) => ({
              href: `${CALENDAR.href}event-${i}.ics`,
            }))
          ),
          { status: 207 }
        );
      }
      gets += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response(ics(`some-other-uid-${url}`), { status: 200 });
    });

    const found = await findEventResourceByUid('Basic x', CALENDAR, UID);

    expect(found).toEqual({ ok: true, href: null });
    expect(gets).toBe(total);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(CALDAV_SCAN_CONCURRENCY);
  });

  it('находит событие по UID из тела', async () => {
    installFetch((url, method) => {
      if (method === 'PROPFIND') {
        return new Response(
          multistatus([
            { href: `${CALENDAR.href}event-0.ics` },
            { href: `${CALENDAR.href}event-1.ics` },
          ]),
          { status: 207 }
        );
      }
      if (url === resourceUrl('event-1.ics')) {
        return new Response(ics(UID), { status: 200 });
      }
      return new Response(ics(OTHER_UID), { status: 200 });
    });

    await expect(findEventResourceByUid('Basic x', CALENDAR, UID)).resolves.toEqual({
      ok: true,
      href: `${CALENDAR.href}event-1.ics`,
    });
  });

  it('список коллекции не отдался: это ошибка, а не «не найдено»', async () => {
    installFetch(() => new Response('', { status: 500 }));

    await expect(findEventResourceByUid('Basic x', CALENDAR, UID)).resolves.toEqual({
      ok: false,
      error: 'caldav_list_failed_500',
    });
  });
});
