// src/lib/bot/chatHandler.ts — команда /chat: привязка группового чата к доске.
//
// Сценарий (решение владельца, 2026-12-19):
//   1. админ пишет /chat в групповом чате;
//   2. бот показывает кнопки с досками, где этот пользователь owner/admin;
//   3. после выбора чат привязывается к доске (workspace_telegram_chats).
//
// Управление привязками — в настройках доски («Привязанные чаты»), там же
// крестик отвязывает чат.
//
// Право на привязку проверяется ДВАЖДЫ: при показе кнопок и при нажатии
// (кнопку в группе видит любой участник — нажимать может не админ).

import {
  sendMessage,
  answerCallbackQuery,
  editMessageText,
  escapeHtml,
} from '../../../lib/bot';
import type { InlineKeyboardMarkup } from '../../../types/telegram';
import {
  getUserAdminWorkspaces,
  getWorkspaceTitle,
  isWorkspaceAdmin,
  linkChatToWorkspace,
} from './chatBindings';
import { resolveProfileId } from './workspaceResolver';

export const CHAT_LINK_PREFIX = 'chat_link:';

const MAX_BUTTONS = 8;

export function buildChatLinkKeyboard(
  workspaces: Array<{ id: string; slug: string; title?: string }>,
  chatId: number
): InlineKeyboardMarkup {
  const buttons = workspaces.slice(0, MAX_BUTTONS).map((ws) => ({
    text: ws.title || ws.slug,
    callback_data: `${CHAT_LINK_PREFIX}${ws.id}:${chatId}`,
  }));

  return {
    inline_keyboard: buttons.map((btn) => [
      {
        text: btn.text,
        callback_data: btn.callback_data,
      },
    ]),
  };
}

export function parseChatLinkCallbackData(
  data: string
): { workspaceId: string; chatId: number } | null {
  if (!data || !data.startsWith(CHAT_LINK_PREFIX)) return null;
  const rest = data.slice(CHAT_LINK_PREFIX.length);
  const sep = rest.lastIndexOf(':');
  if (sep <= 0) return null;

  const workspaceId = rest.slice(0, sep);
  const chatId = Number(rest.slice(sep + 1));
  // chat_id у групп и супергрупп Telegram ОТРИЦАТЕЛЬНЫЙ (-100xxxxxxxxxx),
  // поэтому знак отбрасывать нельзя — проверяем только «это число и не ноль».
  if (!workspaceId || !Number.isFinite(chatId) || chatId === 0) return null;

  return { workspaceId, chatId };
}

/**
 * /chat — показать список досок для привязки текущего чата.
 */
export async function handleChatLinkCommand(params: {
  token: string;
  chatId: number;
  chatType: string;
  userId: number;
  chatTitle?: string | null;
}): Promise<void> {
  const { token, chatId, chatType, userId } = params;

  if (chatType === 'private') {
    await sendMessage(token, {
      chat_id: chatId,
      text: '🔗 Привязка чатов доступна в групповых чатах: добавьте бота в группу и повторите /chat там.',
    });
    return;
  }

  const profileId = await resolveProfileId(userId);
  if (!profileId) {
    await sendMessage(token, {
      chat_id: chatId,
      text: '👤 Сначала выполните /start в личном чате с ботом, чтобы я вас узнал.',
    });
    return;
  }

  const workspaces = await getUserAdminWorkspaces(profileId);
  if (workspaces.length === 0) {
    await sendMessage(token, {
      chat_id: chatId,
      text: '🚫 Нет досок, где вы администратор. Привязать чат может владелец или админ доски.',
    });
    return;
  }

  await sendMessage(token, {
    chat_id: chatId,
    text: '🔗 К какой доске привязать этот чат?',
    reply_markup: buildChatLinkKeyboard(workspaces, chatId),
  });
}

/**
 * Нажатие кнопки привязки. Права перепроверяются: кнопку в группе может
 * нажать кто угодно.
 */
export async function handleChatLinkCallback(params: {
  token: string;
  callbackQuery: {
    id: string;
    data?: string;
    from?: { id: number };
    message?: { message_id: number; chat?: { id: number; title?: string } };
  };
}): Promise<void> {
  const { token, callbackQuery } = params;

  const parsed = parseChatLinkCallbackData(callbackQuery.data ?? '');
  if (!parsed) {
    await answerCallbackQuery(token, {
      callback_query_id: callbackQuery.id,
      text: 'Неверная кнопка',
    }).catch(() => {});
    return;
  }

  const { workspaceId, chatId } = parsed;

  // Чат, в котором нажата кнопка, должен совпадать с чатом в данных кнопки:
  // иначе можно было бы подсунуть привязку другого чата.
  const buttonChatId = callbackQuery.message?.chat?.id;
  if (buttonChatId !== undefined && buttonChatId !== chatId) {
    await answerCallbackQuery(token, {
      callback_query_id: callbackQuery.id,
      text: 'Чат не совпадает',
      show_alert: true,
    }).catch(() => {});
    return;
  }

  const userId = callbackQuery.from?.id;
  const profileId = userId ? await resolveProfileId(userId) : null;
  if (!profileId || !(await isWorkspaceAdmin(profileId, workspaceId))) {
    await answerCallbackQuery(token, {
      callback_query_id: callbackQuery.id,
      text: 'Нужны права администратора доски',
      show_alert: true,
    }).catch(() => {});
    return;
  }

  const title = await getWorkspaceTitle(workspaceId);
  const result = await linkChatToWorkspace({
    workspaceId,
    chatId,
    chatTitle: callbackQuery.message?.chat?.title ?? null,
    linkedByProfileId: profileId,
  });

  if (!result.ok) {
    await answerCallbackQuery(token, {
      callback_query_id: callbackQuery.id,
      text: 'Не удалось привязать чат',
      show_alert: true,
    }).catch(() => {});
    return;
  }

  await answerCallbackQuery(token, {
    callback_query_id: callbackQuery.id,
    text: 'Чат привязан',
  }).catch(() => {});

  const messageId = callbackQuery.message?.message_id;
  if (messageId !== undefined) {
    try {
      await editMessageText(token, {
        chat_id: chatId,
        message_id: messageId,
        text: `✅ Чат привязан к доске <b>${escapeHtml(title)}</b>.`,
        parse_mode: 'HTML',
      });
    } catch (err) {
      console.warn('[chatHandler] editMessageText failed:', err);
    }
  }
}
