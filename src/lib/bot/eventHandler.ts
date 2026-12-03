// src/lib/bot/eventHandler.ts — Обработка команды /event (события в календаре)
// Создаёт событие в calendar_events (provider='manual'), опционально генерирует
// ссылку на Телемост, ставит напоминание через enrichment_queue (триггер БД).

import { createClient } from '@supabase/supabase-js';
import type { Message } from '../../../types/telegram';
import {
  sendRichMessage,
  sendChatAction,
  setMessageReaction,
  escapeHtml,
  miniAppDeepLink,
  buildInlineKeyboard,
} from '../../../lib/bot';
import { parseEventFromText } from './eventParser';
import { generateTelemostLink } from './telemost';
import { resolveProfileId } from './workspaceResolver';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

const BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME ?? 'onitaskbot';
const MINI_APP_SHORT_NAME = 'onitask';

function eventDeepLink(eventId: string): string {
  return miniAppDeepLink(`event_${eventId}`);
}

export async function handleTextEvent(
  msg: Message,
  text: string,
  workspaceId: string
): Promise<void> {
  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? 0;
  const messageId = msg.message_id;

  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});
  await sendChatAction(BOT_TOKEN!, {
    chat_id: chatId,
    action: 'typing',
  }).catch(() => {});

  // 1. Парсим событие из текста
  const parsed = await parseEventFromText(text);
  if (!parsed) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Не удалось распознать событие. Попробуйте переформулировать.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(
      () => {}
    );
    return;
  }

  // 2. Резолвим профиль пользователя
  const profileId = await resolveProfileId(userId);
  if (!profileId) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Профиль не найден. Начните с /start.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(
      () => {}
    );
    return;
  }

  // 3. Проверяем подключение календаря (fallback — создаём локально)
  let calendarWarning = '';
  const { data: connections } = await supabase
    .from('calendar_connections')
    .select('id, provider, is_active')
    .eq('profile_id', profileId)
    .eq('is_active', true)
    .limit(1);

  if (!connections || connections.length === 0) {
    calendarWarning =
      '\\n\\n⚠️ У вас не подключён внешний календарь (Яндекс/Outlook). Событие создаётся локально в onitask и будет видно только вам. Подключите календарь в приложении, чтобы синхронизировать.';
  }

  // 4. Генерируем ссылку на Телемост если нужно
  let telemostLink: string | null = null;
  if (parsed.create_telemost) {
    telemostLink = await generateTelemostLink(parsed.title);
  }

  // 5. Создаём событие в calendar_events
  const insertPayload: Record<string, unknown> = {
    profile_id: profileId,
    provider: 'manual',
    title: parsed.title,
    description: parsed.description ?? null,
    start_at: parsed.start_at,
    end_at: parsed.end_at,
    reminder_minutes_before: parsed.reminder_minutes_before,
    participants: parsed.participants.length > 0 ? parsed.participants : null,
    telemost_link: telemostLink,
    remote_event_id: `manual_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    is_all_day: false,
    created_by: profileId,
    updated_by: profileId,
  };

  const { data: createdEvent, error: insertError } = await supabase
    .from('calendar_events')
    .insert(insertPayload)
    .select('id, title, start_at, end_at, reminder_minutes_before, telemost_link')
    .single();

  if (insertError || !createdEvent) {
    console.error('[EventHandler] Insert error:', insertError);
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Не удалось создать событие. Попробуйте позже.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(
      () => {}
    );
    return;
  }

  // 6. Отправляем подтверждение с 2 кнопками
  const startFormatted = new Date(parsed.start_at).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
  const endFormatted = new Date(parsed.end_at).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });

  const reminderText =
    parsed.reminder_minutes_before === null
      ? 'без напоминания'
      : parsed.reminder_minutes_before >= 1440
        ? 'за 1 день'
        : `за ${parsed.reminder_minutes_before} мин`;

  const lines: string[] = [];
  lines.push(`✅ Событие создано`);
  lines.push(`📅 <b>${escapeHtml(parsed.title)}</b>`);
  lines.push(`${startFormatted} — ${endFormatted}`);
  lines.push(`🔔 Напомнить: ${reminderText}`);

  if (telemostLink) {
    lines.push(`🔗 Телемост: ${telemostLink}`);
  }

  if (parsed.participants && parsed.participants.length > 0) {
    const names = parsed.participants.map((p) => p.name).join(', ');
    lines.push(`👥 Участники: ${escapeHtml(names)}`);
  }

  lines.push(calendarWarning);

  const replyMarkup = buildInlineKeyboard([
    {
      text: '📱 Посмотреть в приложении',
      url: eventDeepLink(createdEvent.id as string),
    },
    {
      text: '🗑 Удалить событие',
      callback_data: `event_delete:${createdEvent.id}`,
    },
  ]);

  await sendRichMessage(BOT_TOKEN!, {
    chat_id: chatId,
    rich_message: {
      html: lines.join('\\n'),
    },
    reply_markup: replyMarkup,
  });

  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '✅').catch(
    () => {}
  );
}

export async function handleVoiceEvent(
  msg: Message,
  workspaceId: string
): Promise<void> {
  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? 0;
  const messageId = msg.message_id;
  const voice = msg.voice || msg.audio;

  if (!voice) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Голосовое сообщение не найдено.',
      },
    });
    return;
  }

  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});

  // 1. Скачиваем голосовое
  const fileId = (voice as { file_id?: string }).file_id || '';
  const { data: fileInfo } = await supabase
    .from('task_attachments')
    .select('*')
    .limit(0); // noop to keep supabase client usage pattern

  // Используем ту же логику скачивания, что и в taskHandler
  const audioUrl = await downloadVoiceFile(fileId);
  if (!audioUrl) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Не удалось скачать голосовое сообщение.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(
      () => {}
    );
    return;
  }

  // 2. Транскрибируем
  const transcript = await transcribeAudio(audioUrl);
  if (!transcript || !transcript.trim()) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html:
          '⚠️ Не удалось разобрать аудио — попробуйте ещё раз или напишите текстом.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(
      () => {}
    );
    return;
  }

  // 3. Парсим как текстовое событие
  const fakeMsg: Message = {
    ...msg,
    text: transcript,
  } as Message;

  await handleTextEvent(fakeMsg, transcript, workspaceId);
}

async function downloadVoiceFile(fileId: string): Promise<string | null> {
  if (!BOT_TOKEN) return null;
  try {
    const getFileResp = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`
    );
    if (!getFileResp.ok) return null;
    const getFileData = await getFileResp.json();
    const filePath = getFileData?.result?.file_path;
    if (!filePath) return null;
    return `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
  } catch {
    return null;
  }
}

async function transcribeAudio(audioUrl: string): Promise<string> {
  try {
    const response = await fetch(audioUrl);
    if (!response.ok) return '';
    const blob = await response.blob();
    const formData = new FormData();
    formData.append('audio', blob, 'voice.ogg');
    formData.append('language', 'ru');

    const transcribeResp = await fetch('/api/ai/transcribe', {
      method: 'POST',
      body: formData,
    });

    if (!transcribeResp.ok) return '';
    const result = await transcribeResp.json();
    return result.text ?? result.transcript ?? '';
  } catch {
    return '';
  }
}

/**
 * Удаляет событие по ID (callback из кнопки «Удалить событие»).
 * Проверяет владение через profile_id.
 */
export async function deleteEvent(
  eventId: string,
  telegramUserId: number,
  chatId: number
): Promise<{ ok: boolean; message: string }> {
  const profileId = await resolveProfileId(telegramUserId);
  if (!profileId) {
    return { ok: false, message: '⚠️ Профиль не найден.' };
  }

  // Проверяем владение событием
  const { data: event, error: fetchError } = await supabase
    .from('calendar_events')
    .select('id, title, profile_id')
    .eq('id', eventId)
    .eq('profile_id', profileId)
    .maybeSingle();

  if (fetchError || !event) {
    return { ok: false, message: '⚠️ Событие не найдено или вы не являетесь его владельцем.' };
  }

  // Удаляем — триггер trg_cancel_calendar_reminder автоматически снимет напоминание
  const { error: deleteError } = await supabase
    .from('calendar_events')
    .delete()
    .eq('id', eventId)
    .eq('profile_id', profileId);

  if (deleteError) {
    console.error('[EventHandler] Delete error:', deleteError);
    return { ok: false, message: '⚠️ Не удалось удалить событие.' };
  }

  return {
    ok: true,
    message: `✅ Событие «${escapeHtml(event.title as string)}» удалено.`,
  };
}