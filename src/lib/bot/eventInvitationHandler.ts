// src/lib/bot/eventInvitationHandler.ts — ответ на приглашение в событие.
//
// Ключевое отличие от прежнего «записать за участника»: событие в календаре
// приглашённого создаётся ЕГО собственным подключением и только после его
// согласия. Ошибка записи поэтому приходит тому, кто может её починить, —
// самому участнику, а не создателю.
//
// Идемпотентность: право на ответ забирается атомарно (pending → accepted /
// declined). Повторное нажатие или повторная доставка callback_query получают
// отказ и второй копии не создают.

import {
  answerCallbackQuery,
  editMessageText,
  sendMessage,
  escapeHtml,
  buildInlineKeyboard,
} from '../../../lib/bot';
import { USER_TIME_ZONE } from './eventParser';
import { resolveProfileId } from './workspaceResolver';
import {
  createCalendarEvent,
  findActiveCalendarConnection,
  getProfileDisplayName,
  linkEventCopy,
} from './calendarEvents';
import {
  attachInvitationCopy,
  claimInvitation,
  getInvitation,
  getProfileTelegramId,
  getSourceEvent,
  releaseInvitation,
} from './eventInvitations';
import { calendarSettingsUrl, createErrorMessage } from './eventHandler';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

export type InvitationAction = 'accept' | 'decline';

/** Разбирает `evinv:accept:<uuid>` / `evinv:decline:<uuid>`. */
export function parseInvitationCallback(
  data: string
): { action: InvitationAction; invitationId: string } | null {
  if (!data.startsWith('evinv:')) return null;

  const parts = data.split(':');
  const action = parts[1];
  const invitationId = parts[2];

  if (action !== 'accept' && action !== 'decline') return null;
  if (!invitationId) return null;

  return { action, invitationId };
}

/** Дата события в московской зоне — той же, что и в карточках бота. */
function formatWhen(startAt: string): string {
  return new Date(startAt).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: USER_TIME_ZONE,
  });
}

/**
 * Обрабатывает нажатие «Принять» / «Отклонить».
 *
 * `callbackQueryId` обязателен: без answerCallbackQuery кнопка у пользователя
 * висит в состоянии загрузки, даже если сообщение уже переписано.
 */
export async function handleEventInvitationAction(params: {
  action: InvitationAction;
  invitationId: string;
  telegramUserId: number | undefined;
  chatId: number;
  messageId?: number;
  callbackQueryId: string;
}): Promise<void> {
  const { action, invitationId, telegramUserId, chatId, messageId, callbackQueryId } =
    params;

  const answer = async (opts?: { text?: string; show_alert?: boolean }) => {
    try {
      await answerCallbackQuery(BOT_TOKEN!, {
        callback_query_id: callbackQueryId,
        ...opts,
      });
    } catch (err) {
      console.warn('[EventInvitation] answerCallbackQuery failed:', err);
    }
  };

  const profileId = await resolveProfileId(telegramUserId ?? 0);
  if (!profileId) {
    await answer({ text: 'Профиль не найден. Начните с /start.', show_alert: true });
    return;
  }

  const invitation = await getInvitation(invitationId);
  if (!invitation) {
    // Приглашение исчезает вместе с событием (FK ON DELETE CASCADE).
    await answer({ text: 'Приглашение не найдено или событие удалено.', show_alert: true });
    return;
  }

  if (invitation.inviteeProfileId !== profileId) {
    await answer({ text: 'Это приглашение не для вас.', show_alert: true });
    return;
  }

  if (invitation.status !== 'pending') {
    await answer({
      text:
        invitation.status === 'accepted'
          ? 'Вы уже приняли это приглашение.'
          : 'Вы уже отклонили это приглашение.',
      show_alert: true,
    });
    return;
  }

  const source = await getSourceEvent(invitation.sourceEventId);
  if (!source) {
    await answer({ text: 'Событие уже удалено.', show_alert: true });
    return;
  }

  if (action === 'decline') {
    const claimed = await claimInvitation(invitation.id, 'declined');
    if (!claimed) {
      await answer({ text: 'Уже обработано.', show_alert: true });
      return;
    }
    await answer();

    await replaceInvitationMessage({
      chatId,
      messageId,
      text:
        `❌ Вы отклонили приглашение на событие «${escapeHtml(source.title)}».\n\n` +
        `📅 ${formatWhen(source.start_at)}`,
    });

    await notifyInviter({
      inviterProfileId: invitation.inviterProfileId,
      inviteeProfileId: profileId,
      title: source.title,
      accepted: false,
    });
    return;
  }

  // Принятие. Календарь проверяется ДО claim: отсутствие подключения не должно
  // «съесть» приглашение — участник подключит календарь и нажмёт ещё раз.
  const connection = await findActiveCalendarConnection(profileId);
  if (!connection) {
    await answer({
      text: 'Сначала подключите календарь — приглашение останется в силе.',
      show_alert: true,
    });
    await sendMessage(BOT_TOKEN!, {
      chat_id: chatId,
      text:
        '📅 Чтобы принять приглашение, подключите календарь.\n\n' +
        'После подключения нажмите «Принять» ещё раз.',
      reply_markup: buildInlineKeyboard([
        { text: '📅 Подключить календарь', url: calendarSettingsUrl() },
      ]),
    }).catch((err) => {
      console.warn('[EventInvitation] connect hint failed:', err);
    });
    return;
  }

  const claimed = await claimInvitation(invitation.id, 'accepted');
  if (!claimed) {
    await answer({ text: 'Уже обработано.', show_alert: true });
    return;
  }
  await answer();

  const copy = await createCalendarEvent({
    profileId,
    connectionId: connection.id,
    event: {
      title: source.title,
      description: source.description,
      start_at: source.start_at,
      end_at: source.end_at,
      reminder_minutes_before: source.reminder_minutes_before,
      participants: source.participants,
      telemost_link: source.telemost_link,
    },
  });

  if (!copy.ok) {
    console.error('[EventInvitation] copy failed:', copy.error);
    // Приглашение возвращается в pending: починив пароль приложения, участник
    // сможет нажать «Принять» снова. Кнопки на сообщении остаются.
    await releaseInvitation(invitation.id);
    await sendMessage(BOT_TOKEN!, {
      chat_id: chatId,
      text:
        '⚠️ Не удалось записать событие в ваш календарь.\n\n' +
        `${createErrorMessage(copy.error, copy.hint)}\n\n` +
        'Приглашение осталось в силе — нажмите «Принять» ещё раз.',
    }).catch((err) => {
      console.warn('[EventInvitation] failure notice failed:', err);
    });
    return;
  }

  // Связь обязательна: без неё копию нельзя будет удалить вместе с исходником.
  const linked = await linkEventCopy({
    copyEventId: copy.event_id,
    sourceEventId: invitation.sourceEventId,
  });
  if (!linked.ok) {
    console.error('[EventInvitation] link copy failed:', linked.error);
  }

  await attachInvitationCopy({
    invitationId: invitation.id,
    copyEventId: copy.event_id,
  });

  await replaceInvitationMessage({
    chatId,
    messageId,
    text:
      `✅ Событие «${escapeHtml(source.title)}» добавлено в ваш календарь.\n\n` +
      `📅 ${formatWhen(source.start_at)}`,
  });

  await notifyInviter({
    inviterProfileId: invitation.inviterProfileId,
    inviteeProfileId: profileId,
    title: source.title,
    accepted: true,
  });
}

/**
 * Переписывает сообщение-приглашение и снимает кнопки.
 *
 * Кнопки снимать обязательно: иначе после ответа участник сможет нажать ещё
 * раз, и сообщение будет выглядеть как неотвеченное.
 */
async function replaceInvitationMessage(params: {
  chatId: number;
  messageId?: number;
  text: string;
}): Promise<void> {
  if (!params.messageId) return;

  try {
    await editMessageText(BOT_TOKEN!, {
      chat_id: params.chatId,
      message_id: params.messageId,
      text: params.text,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] },
    });
  } catch (err) {
    console.warn('[EventInvitation] edit invitation message failed:', err);
  }
}

/**
 * Отбивка создателю о решении участника.
 *
 * Молчание здесь было бы ошибкой: создатель позвал человека и должен знать,
 * придёт он или нет. Неудача отправки ничего не откатывает — ответ уже
 * сохранён, а копия (если принято) уже в календаре участника.
 */
async function notifyInviter(params: {
  inviterProfileId: string;
  inviteeProfileId: string;
  title: string;
  accepted: boolean;
}): Promise<void> {
  const telegramId = await getProfileTelegramId(params.inviterProfileId);
  if (!telegramId) {
    console.warn('[EventInvitation] inviter has no telegram_id');
    return;
  }

  const inviteeName = await getProfileDisplayName(params.inviteeProfileId);

  const text = params.accepted
    ? `✅ <b>${escapeHtml(inviteeName)}</b> — событие «${escapeHtml(params.title)}» принято.`
    : `❌ <b>${escapeHtml(inviteeName)}</b> — событие «${escapeHtml(params.title)}» отклонено.`;

  try {
    await sendMessage(BOT_TOKEN!, {
      chat_id: telegramId,
      text,
      parse_mode: 'HTML',
    });
  } catch (err) {
    console.warn('[EventInvitation] inviter notification failed:', err);
  }
}
