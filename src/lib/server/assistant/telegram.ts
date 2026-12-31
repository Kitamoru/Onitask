// src/lib/server/assistant/telegram.ts
// Отправка ответов/файлов ассистента в Telegram (plain text + документы).
// Токен не логируется и не возвращается наружу.

import type { GeneratedAssistantFile } from './files';

export interface SentAssistantMessage {
  messageId: number;
}

function botToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('telegram_token_missing');
  return token;
}

async function telegramRequest(
  method: string,
  init: { body: BodyInit; headers?: Record<string, string> },
  fetchImpl: typeof fetch = fetch,
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetchImpl('https://api.telegram.org/bot' + botToken() + '/' + method, {
      method: 'POST',
      ...init,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok || !payload?.result) {
      throw new Error('telegram_send_failed');
    }
    return payload.result;
  } catch (error) {
    if (error instanceof Error && error.message === 'telegram_send_failed') throw error;
    throw new Error('telegram_send_failed');
  } finally {
    clearTimeout(timer);
  }
}

export async function sendAssistantTelegramText(params: {
  chatId: number;
  text: string;
  replyToMessageId?: number | null;
  messageThreadId?: number | null;
  fetchImpl?: typeof fetch;
  maxChars?: number;
}): Promise<SentAssistantMessage> {
  const text = params.text.slice(0, params.maxChars ?? 3900);
  const body: Record<string, unknown> = {
    chat_id: params.chatId,
    text,
    link_preview_options: { is_disabled: true },
  };
  if (params.replyToMessageId) body.reply_to_message_id = params.replyToMessageId;
  if (params.messageThreadId !== null && params.messageThreadId !== undefined) {
    body.message_thread_id = params.messageThreadId;
  }
  const result = await telegramRequest(
    'sendMessage',
    {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    params.fetchImpl,
  );
  const messageId = Number(result?.message_id);
  if (!Number.isFinite(messageId)) throw new Error('telegram_send_failed');
  return { messageId };
}

export async function sendAssistantTelegramDocument(params: {
  chatId: number;
  file: GeneratedAssistantFile;
  replyToMessageId?: number | null;
  messageThreadId?: number | null;
  caption?: string;
  fetchImpl?: typeof fetch;
}): Promise<SentAssistantMessage> {
  const form = new FormData();
  form.append('chat_id', String(params.chatId));
  if (params.replyToMessageId) form.append('reply_to_message_id', String(params.replyToMessageId));
  if (params.messageThreadId !== null && params.messageThreadId !== undefined) {
    form.append('message_thread_id', String(params.messageThreadId));
  }
  if (params.caption) form.append('caption', params.caption.slice(0, 900));
  const bytes = new Uint8Array(params.file.bytes);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: params.file.mimeType });
  form.append('document', blob, params.file.filename);

  const result = await telegramRequest(
    'sendDocument',
    { body: form },
    params.fetchImpl,
  );
  const messageId = Number(result?.message_id);
  if (!Number.isFinite(messageId)) throw new Error('telegram_send_failed');
  return { messageId };
}
