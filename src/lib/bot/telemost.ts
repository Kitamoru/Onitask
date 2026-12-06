// src/lib/bot/telemost.ts — ссылка на созвон в Яндекс Телемосте.
//
// Встречу создаёт Edge Function calendar-sync: OAuth-токен пользователя
// хранится зашифрованным (INV-17) и расшифровывается только там, поэтому
// приложение и бот токен не видят и передать его в браузер не могут.
//
// Раньше здесь был статический YANDEX_TELEMOST_OAUTH_TOKEN из окружения.
// Переменная не была задана ни в Vercel, ни локально, поэтому запрос к API
// не выполнялся вовсе, а пользователь получал карточку без ссылки и без
// объяснения причины. Теперь ошибка возвращается наружу и попадает в карточку.

import { callCalendarSync } from './calendarEvents';

export type TelemostResult =
  | { ok: true; join_url: string }
  | { ok: false; error: string; hint?: string; status?: number };

/**
 * Создаёт видеовстречу и возвращает join_url.
 *
 * Сетевой сбой не бросается наружу, а возвращается как `{ ok: false }`:
 * событие должно быть создано в календаре даже тогда, когда ссылку получить
 * не удалось.
 */
export async function createTelemostConference(params: {
  profileId: string;
  connectionId: string;
  title: string;
}): Promise<TelemostResult> {
  let status = 0;
  let data: Record<string, unknown> = {};

  try {
    const response = await callCalendarSync('create_telemost_conference', {
      profile_id: params.profileId,
      provider: 'yandex',
      connection_id: params.connectionId,
      title: params.title,
    });
    status = response.status;
    data = response.data;
  } catch (err) {
    console.error('[Telemost] calendar-sync request failed:', err);
    return { ok: false, error: 'telemost_request_failed' };
  }

  const joinUrl = data?.join_url;
  if (status >= 400 || typeof joinUrl !== 'string' || joinUrl === '') {
    return {
      ok: false,
      error: String(data?.error ?? 'telemost_create_failed'),
      hint: data?.hint ? String(data.hint) : undefined,
      status,
    };
  }

  return { ok: true, join_url: joinUrl };
}

/**
 * Ошибки, при которых помогает только переподключение календаря.
 *
 * Скоуп telemost-api:conferences.create выдаётся в момент авторизации, и
 * refresh_token его не добавляет — старый токен так и останется без права
 * создавать встречи.
 */
const REAUTH_ERRORS = new Set([
  'telemost_forbidden',
  'telemost_scope_missing',
  'token_refresh_failed',
  'oauth_tokens_undecryptable',
]);

export function telemostNeedsReauth(error: string): boolean {
  return REAUTH_ERRORS.has(error);
}

/** Причина для карточки — по-русски, с кодом ошибки для диагностики. */
export function telemostFailureText(error: string, hint?: string): string {
  switch (error) {
    case 'telemost_scope_missing':
      return 'у токена Яндекса нет права создавать встречи — переподключите календарь и разрешите доступ к Телемосту.';
    case 'telemost_forbidden':
      return 'Яндекс не разрешил создать встречу. Переподключите календарь и разрешите доступ к Телемосту.';
    case 'token_refresh_failed':
    case 'oauth_tokens_undecryptable':
      return 'токен Яндекса устарел — переподключите календарь.';
    case 'telemost_no_join_url':
    case 'telemost_bad_response':
      return 'Яндекс ответил без ссылки на встречу.';
    case 'telemost_request_failed':
      return 'не удалось связаться с сервисом.';
    default:
      return hint ? `${error}: ${hint}` : error;
  }
}
