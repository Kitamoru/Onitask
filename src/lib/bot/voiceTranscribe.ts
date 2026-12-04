// src/lib/bot/voiceTranscribe.ts — распознавание голоса в Telegram.
//
// Отдельный модуль, потому что распознавание нужно двум путям (задача и
// событие), а вторая копия была сломана: URL /api/ai/transcribe относительный,
// и в Node-рантайме такой fetch падает с "Failed to parse URL", плюс запрос
// уходил без Authorization — эндпоинт его отклоняет.

import { getVoiceFileUrl } from '../../../lib/bot';

/**
 * Распознаёт голосовое сообщение Telegram.
 *
 * Возвращает текст или null: null означает «распознать не удалось», и вызов
 * решает, что сказать пользователю.
 */
export async function transcribeTelegramVoice(fileId: string): Promise<string | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const baseUrl =
    process.env.NEXT_PUBLIC_WEBAPP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '');

  if (!token || !serviceKey || !baseUrl) {
    console.warn('[Voice] transcription is not configured');
    return null;
  }

  const fileUrl = await getVoiceFileUrl(token, fileId);
  if (!fileUrl) return null;

  const audioRes = await fetch(fileUrl);
  if (!audioRes.ok) {
    console.warn('[Voice] audio download failed:', audioRes.status);
    return null;
  }

  const formData = new FormData();
  formData.append('audio', await audioRes.blob(), 'voice.ogg');

  try {
    const res = await fetch(`${baseUrl}/api/ai/transcribe`, {
      method: 'POST',
      // Эндпоинт пускает только сервер-в-сервер: init_data у бота нет.
      headers: { Authorization: `Bearer ${serviceKey}` },
      body: formData,
    });

    if (!res.ok) {
      console.warn('[Voice] transcription failed:', res.status);
      return null;
    }

    const data = (await res.json()) as { text?: string; transcript?: string };
    const text = (data.text ?? data.transcript ?? '').trim();
    return text || null;
  } catch (err) {
    console.error('[Voice] transcription error:', err);
    return null;
  }
}
