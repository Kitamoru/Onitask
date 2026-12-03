// src/lib/bot/telemost.ts — Генерация ссылок на созвон в Яндекс Телемосте
// Вызов POST https://cloud-api.yandex.net/v1/telemost-api/conferences
// Требует YANDEX_TELEMOST_OAUTH_TOKEN в переменных окружения.

const TELEMOST_API_URL = 'https://cloud-api.yandex.net/v1/telemost-api/conferences';

interface TelemostCreateResponse {
  id: string;
  join_url: string;
  access_level?: string;
  waiting_room_level?: string;
}

/**
 * Создаёт видеовстречу в Яндекс Телемосте и возвращает join_url.
 * Если токен не настроен — возвращает null (звонок будет без ссылки).
 */
export async function generateTelemostLink(
  title: string
): Promise<string | null> {
  const token = process.env.YANDEX_TELEMOST_OAUTH_TOKEN;
  if (!token) {
    console.warn('[Telemost] YANDEX_TELEMOST_OAUTH_TOKEN not configured');
    return null;
  }

  try {
    const resp = await fetch(TELEMOST_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        waiting_room_level: 'PUBLIC',
      }),
    });

    if (!resp.ok) {
      console.error('[Telemost] API error:', resp.status, await resp.text());
      return null;
    }

    const data: TelemostCreateResponse = await resp.json();
    return data.join_url ?? null;
  } catch (err) {
    console.error('[Telemost] Request failed:', err);
    return null;
  }
}
