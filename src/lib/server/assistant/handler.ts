// src/lib/server/assistant/handler.ts
// Ветка Telegram-вебхука: проверки, тред, запись вопроса в очередь, after().

import { setMessageReaction } from '../../../../lib/bot';
import {
  ASSISTANT_DEFAULTS,
  isAssistantChatType,
  stripAssistantMention,
} from './policy';
import {
  checkAssistantRateLimit,
  checkAssistantWorkerAllowed,
  getAssistantConnector,
  getAssistantSettings,
  getLinkedAssistantChat,
  hasAssistantQuestionForUpdate,
  isAssistantConnectorUsable,
  resolveAssistantWorker,
} from './settings';
import {
  insertAssistantQuestion,
  insertAssistantUserMessage,
  resolveAssistantThread,
} from './store';
import { sendAssistantTelegramText } from './telegram';
import { processAssistantQuestion } from './worker';
import { handleAssistantDeletionConfirmation } from './deleteConfirmation';

export interface AssistantWebhookParams {
  updateId: number;
  message: any;
  chatId: number;
  chatType: string;
  workspaceId: string;
  userId: number;
  isEdited: boolean;
  botUsername: string | null;
  schedule?: (task: () => Promise<void>) => void;
}

const REFUSAL_TEXT = 'Ассистент доступен участникам доски.';
const RATE_TEXT = '⏳ Слишком много вопросов — попробуйте чуть позже.';
const MAX_REPLY_CONTEXT_CHARS = 1500;

/** Контекст сообщения, на которое отвечает пользователь (reply/quote). */
function extractReplyContext(message: any, botUsername: string | null): string | null {
  const reply = message?.reply_to_message;
  if (!reply) return null;
  const quoteText = typeof message?.quote?.text === 'string' ? message.quote.text.trim() : '';
  const replyText = typeof reply.text === 'string' ? reply.text.trim() : '';
  const replyCaption = typeof reply.caption === 'string' ? reply.caption.trim() : '';
  const raw = quoteText || replyText || replyCaption;
  if (!raw) return null;

  const cleaned = stripAssistantMention(raw, botUsername);
  if (!cleaned) return null;

  const author = reply.from;
  const username =
    typeof author?.username === 'string' && author.username ? '@' + author.username : '';
  const fullName = [author?.first_name, author?.last_name]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ');
  const authorLabel = username || fullName || 'неизвестный автор';
  const who = author?.is_bot ? authorLabel + ' (бот)' : authorLabel;
  const clipped =
    cleaned.length > MAX_REPLY_CONTEXT_CHARS
      ? cleaned.slice(0, MAX_REPLY_CONTEXT_CHARS) + '…'
      : cleaned;
  return 'Ответ на сообщение от ' + who + ':\n«' + clipped + '»';
}

async function replyShort(
  params: AssistantWebhookParams,
  text: string,
): Promise<void> {
  try {
    await sendAssistantTelegramText({
      chatId: params.chatId,
      text,
      replyToMessageId: params.message?.message_id ?? null,
      messageThreadId:
        typeof params.message?.message_thread_id === 'number'
          ? params.message.message_thread_id
          : null,
    });
  } catch {
    // best-effort
  }
}

export async function handleAssistantWebhook(params: AssistantWebhookParams): Promise<boolean> {
  const { message, chatId, chatType, workspaceId, userId } = params;

  if (!isAssistantChatType(chatType)) return false;
  if (params.isEdited) return false;
  if (message?.from?.is_bot) return false;
  if (typeof message?.text !== 'string' || !message.text.trim()) return false;

  // Чат должен быть явно включён для ассистента.
  const chat = await getLinkedAssistantChat(workspaceId, chatId);
  if (!chat || !chat.assistant_enabled) return false;

  const settings = await getAssistantSettings(workspaceId);
  const connector = settings ? await getAssistantConnector(settings.connector_id) : null;
  if (!settings || !isAssistantConnectorUsable(connector, workspaceId)) {
    await replyShort(params, 'Ассистент сейчас недоступен.');
    return true;
  }

  const baseQuestion = stripAssistantMention(message.text, params.botUsername);
  if (!baseQuestion) return false;

  if (baseQuestion.length > ASSISTANT_DEFAULTS.maxQuestionChars) {
    await replyShort(
      params,
      'Вопрос слишком длинный — сократите до ' + ASSISTANT_DEFAULTS.maxQuestionChars + ' символов.',
    );
    return true;
  }

  const handledDeletion = await handleAssistantDeletionConfirmation({
    workspaceId,
    chatId,
    telegramUserId: userId,
    baseQuestion,
    accessMode: settings.access_mode ?? 'read_only',
    agentName: connector!.agent_name,
    reply: (text) => replyShort(params, text),
  });
  if (handledDeletion) return true;

  const replyContext = extractReplyContext(message, params.botUsername);
  const question = replyContext
    ? replyContext + '\n\nВопрос: ' + baseQuestion
    : baseQuestion;

  const resolved = await resolveAssistantWorker(workspaceId, userId);
  if (!resolved || !checkAssistantWorkerAllowed(resolved.worker, settings.audience)) {
    await replyShort(params, REFUSAL_TEXT);
    return true;
  }

  if (await hasAssistantQuestionForUpdate(params.updateId)) return true;

  const limit = await checkAssistantRateLimit(chatId);
  if (!limit.allowed) {
    await replyShort(params, RATE_TEXT);
    return true;
  }

  const messageId = Number(message.message_id);
  if (!Number.isFinite(messageId)) return false;
  const replyToTgMessageId =
    typeof message.reply_to_message?.message_id === 'number'
      ? message.reply_to_message.message_id
      : null;
  const telegramThreadId =
    typeof message.message_thread_id === 'number' ? message.message_thread_id : null;

  const thread = await resolveAssistantThread({
    workspaceId,
    chatId,
    questionMessageId: messageId,
    replyToMessageId: replyToTgMessageId,
    telegramThreadId,
  });
  if (!thread) {
    await replyShort(params, '⚠️ Не удалось сохранить вопрос. Попробуйте позже.');
    return true;
  }

  const userMessage = await insertAssistantUserMessage({
    threadId: thread.threadId,
    workspaceId,
    chatId,
    telegramMessageId: messageId,
    telegramUserId: userId,
    workerId: resolved.worker.id,
    content: question,
  });
  if (!userMessage.ok) {
    if (userMessage.error !== 'duplicate') {
      await replyShort(params, '⚠️ Не удалось сохранить вопрос. Попробуйте позже.');
    }
    return true;
  }

  const inserted = await insertAssistantQuestion({
    workspaceId,
    connectorId: connector!.id,
    chatId,
    threadId: thread.threadId,
    telegramUpdateId: params.updateId,
    telegramUserId: userId,
    workerId: resolved.worker.id,
    role: resolved.worker.role,
    question,
    replyToMessageId: messageId,
    messageThreadId: telegramThreadId,
    policy: settings.policy,
    audience: settings.audience,
    accessMode: settings.access_mode ?? 'read_only',
    webEnabled: settings.web_enabled,
    filesEnabled: settings.files_enabled,
    metadata: {
      reply_to_tg_message_id: replyToTgMessageId,
      reply_context_included: Boolean(replyContext),
      user_message_id: userMessage.id,
    },
  });
  if (!inserted.ok) {
    if (!inserted.duplicate) {
      await replyShort(params, '⚠️ Не удалось сохранить вопрос. Попробуйте позже.');
    }
    return true;
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (token) {
    try {
      await setMessageReaction(token, chatId, messageId, '👀');
    } catch (err) {
      console.warn(
        '[Assistant] reaction failed:',
        err instanceof Error ? err.message.slice(0, 160) : 'unknown',
      );
      await replyShort(params, '⏳ Смотрю…');
    }
  }

  const run = async () => {
    try {
      await processAssistantQuestion(inserted.id);
    } catch (err) {
      console.error(
        '[Assistant] background processing crashed:',
        inserted.id,
        err instanceof Error ? err.message.slice(0, 120) : 'unknown',
      );
    }
  };
  if (params.schedule) params.schedule(run);
  else void run();
  return true;
}
