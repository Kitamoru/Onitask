// src/lib/bot/eventHandler.ts — команда /event: событие в календаре.
//
// Событие уходит в НАСТОЯЩИЙ календарь пользователя (Яндекс CalDAV), а не в
// локальную запись: без подключённого календаря записать событие некуда, и
// пользователь получает отписку «подключите календарь» вместо события, которое
// нигде не появится.
//
// Локальная строка в calendar_events — это зеркало для приложения (список
// событий, напоминания), а не отдельное «локальное событие».

import type { Message } from '../../../types/telegram';
import {
  sendRichMessage,
  sendMessage,
  editMessageText,
  deleteMessage,
  sendChatAction,
  setMessageReaction,
  escapeHtml,
  miniAppDeepLink,
  buildInlineKeyboard,
  buildMultiRowInlineKeyboard,
} from '../../../lib/bot';
import { parseEventFromText, USER_TIME_ZONE, type ParsedEvent } from './eventParser';
import { loadEventRoster } from './eventRoster';
import {
  resolveParticipants,
  type EventRoster,
  type ParticipantOutcome,
} from './eventParticipants';
import { generateTelemostLink } from './telemost';
import { resolveProfileId } from './workspaceResolver';
import {
  createCalendarEvent,
  deleteCalendarEventCascade,
  findActiveCalendarConnection,
  getProfileDisplayName,
  linkEventCopy,
} from './calendarEvents';
import { transcribeTelegramVoice } from './voiceTranscribe';
import { setPendingMode } from './pendingMode';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

/**
 * Deep link на подключение календаря.
 *
 * Namespace `calendar` открывает приложение на экране календаря, где календарь
 * и подключается. Отдельный namespace нужен потому, что `event_` открывает
 * конкретное событие, а тут нужен сам раздел.
 */
function calendarSettingsUrl(): string {
  return miniAppDeepLink('calendar');
}

/** Отписка, когда календарь не подключён. */
const NO_CALENDAR_MESSAGE =
  '📅 Чтобы создавать события, подключите календарь.\n\n' +
  'Откройте приложение → Календарь → Подключить Яндекс. ' +
  'После этого команда /event будет создавать события.';

/**
 * Ошибка записи в календарь → что сказать пользователю.
 *
 * Отдельное сообщение про пароль приложения: без него CalDAV-запись невозможна
 * (OAuth-токен сервер не принимает, CAL-07), и «не удалось создать событие» без
 * объяснения выглядело бы как баг.
 */
function createErrorMessage(error: string, hint?: string): string {
  if (error === 'caldav_password_required') {
    return (
      '⚠️ Не хватает пароля приложения Яндекс.\n\n' +
      'Яндекс ID → Пароли приложений → Календарь. ' +
      'Вставьте его в приложении: Календарь → ваш аккаунт → добавить пароль.'
    );
  }
  if (error === 'caldav_auth_failed_401') {
    return (
      '⚠️ Яндекс отклонил пароль приложения.\n\n' +
      'Проверьте его в приложении: Календарь → ваш аккаунт → обновить пароль.'
    );
  }
  return `⚠️ Не удалось создать событие в календаре${hint ? `: ${hint}` : '.'}`;
}

/**
 * Точка входа команды /event.
 *
 * args — текст после команды. Он пуст, когда событие описано следующим
 * сообщением (после нажатия кнопки /event): тогда включается режим ожидания,
 * и описание приходит через handlePendingEvent.
 */
export async function handleEventCommand(
  msg: Message,
  args: string
): Promise<void> {
  const context = await prepareEventContext(msg);
  if (!context) return;

  // Голос: у голосового сообщения text пуст, а подпись может содержать
  // команду. Голос распознаём, args берём как запасной текст.
  if (msg.voice || msg.audio) {
    const fileId = (msg.voice || msg.audio)?.file_id;
    const transcript = fileId ? await transcribeTelegramVoice(fileId) : null;
    const fallback = args.trim();
    if (!transcript && !fallback) {
      await sendRichMessage(BOT_TOKEN!, {
        chat_id: msg.chat.id,
        rich_message: {
          html: '🎤 Не удалось распознать голосовое сообщение. Попробуйте ещё раз или напишите текстом.',
        },
      });
      await setMessageReaction(BOT_TOKEN!, msg.chat.id, msg.message_id, '❌').catch(
        () => {}
      );
      return;
    }
    await submitEvent(msg, transcript ?? fallback, context);
    return;
  }

  const text = args.trim();
  if (!text) {
    // Описания ещё нет: ждём следующее сообщение. Режим ожидания — общий с
    // задачей, поэтому /task в этот момент уже не сработает.
    await setPendingMode(msg.chat.id, context.profileId, 'event');
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: msg.chat.id,
      rich_message: {
        html: '📝 Для создания события пришлите текст или голосовое сообщение.',
      },
    });
    return;
  }

  await submitEvent(msg, text, context);
}

/**
 * Описание события, пришедшее после нажатия кнопки /event.
 *
 * Это НЕ обработчик задачи: режим ожидания события забирает сообщение раньше
 * ветки черновиков, поэтому после /event текст или голос попадают в календарь,
 * а не в задачу.
 */
export async function handlePendingEvent(msg: Message): Promise<void> {
  const context = await prepareEventContext(msg);
  if (!context) return;

  if (msg.voice || msg.audio) {
    const fileId = (msg.voice || msg.audio)?.file_id;
    const transcript = fileId ? await transcribeTelegramVoice(fileId) : null;
    if (!transcript) {
      await sendRichMessage(BOT_TOKEN!, {
        chat_id: msg.chat.id,
        rich_message: {
          html: '🎤 Не удалось распознать голосовое сообщение. Попробуйте ещё раз или напишите текстом.',
        },
      });
      await setMessageReaction(BOT_TOKEN!, msg.chat.id, msg.message_id, '❌').catch(
        () => {}
      );
      return;
    }
    await submitEvent(msg, transcript, context);
    return;
  }

  const text = (msg.text ?? '').trim();
  if (!text) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: msg.chat.id,
      rich_message: {
        html: '📝 Для создания события пришлите текст или голосовое сообщение.',
      },
    });
    return;
  }

  await submitEvent(msg, text, context);
}

/**
 * Общее для обоих входов: профиль пользователя, его календарь и список людей.
 *
 * Календарь проверяется ДО разбора текста: без подключения событие создавать
 * некуда, и парсить текст впустую незачем.
 *
 * Список людей и описания досок грузятся здесь же: без них модель не знает,
 * кто есть кто, и вернёт «Булат» вместо `truebulat` — а сервер сверяет имена
 * точно и такого участника не найдёт.
 */
async function prepareEventContext(
  msg: Message
): Promise<
  | {
      profileId: string;
      connection: { id: string; provider: string; account: string };
      roster: EventRoster;
      creatorName: string;
    }
  | null
> {
  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? 0;
  const messageId = msg.message_id;

  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});
  await sendChatAction(BOT_TOKEN!, { chat_id: chatId, action: 'typing' }).catch(() => {});

  const profileId = await resolveProfileId(userId);
  if (!profileId) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Профиль не найден. Начните с /start.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
    return null;
  }

  const connection = await findActiveCalendarConnection(profileId);
  if (!connection) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: { html: NO_CALENDAR_MESSAGE },
      reply_markup: buildInlineKeyboard([
        { text: '📅 Подключить календарь', url: calendarSettingsUrl() },
      ]),
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
    return null;
  }

  const [roster, creatorName] = await Promise.all([
    loadEventRoster(profileId),
    getProfileDisplayName(profileId),
  ]);

  return { profileId, connection, roster, creatorName };
}

/**
 * Разбирает текст и записывает событие в календарь.
 *
 * Событие создаётся ВСЕГДА, если оно распознано, — независимо от того, удалось
 * ли добавить участников. Участники добавляются после, и каждый исход
 * попадает в карточку: добавлен / нет календаря / не найден / ошибка записи.
 */
async function submitEvent(
  msg: Message,
  text: string,
  context: {
    profileId: string;
    connection: { id: string; provider: string; account: string };
    roster: EventRoster;
    creatorName: string;
  }
): Promise<void> {
  const chatId = msg.chat.id;
  const messageId = msg.message_id;

  const parsed = await parseEventFromText(text, context.roster);
  if (!parsed) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: {
        html: '⚠️ Не удалось распознать событие. Попробуйте переформулировать.',
      },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
    return;
  }

  const telemostLink = parsed.create_telemost
    ? await generateTelemostLink(parsed.title)
    : null;

  const description = buildDescription(parsed, telemostLink);

  const outcomes = resolveParticipants(
    context.roster,
    parsed.participants.map((p) => p.name),
  );

  // В календарь и в напоминание попадают только те, кого сервер опознал как
  // коллегу, плюс сам создатель. Нераспознанные имена не сохраняются нигде
  // (решение владельца): о них честно сказано в карточке, а выдумывать
  // участника нельзя.
  //
  // Создатель в списке обязателен: без него участник получает напоминание
  // «Участники: truebulat» и не знает, кто его позвал. Копия получает тот же
  // список, поэтому каждый видит всю встречу целиком.
  const participants = [
    { name: context.creatorName },
    ...outcomes.filter((o) => o.kind !== 'not_found').map((o) => ({ name: o.name })),
  ];

  const result = await createCalendarEvent({
    profileId: context.profileId,
    connectionId: context.connection.id,
    event: {
      title: parsed.title,
      description,
      start_at: parsed.start_at,
      end_at: parsed.end_at,
      reminder_minutes_before: parsed.reminder_minutes_before,
      participants,
      telemost_link: telemostLink,
    },
  });

  if (!result.ok) {
    console.error('[EventHandler] calendar create failed:', result.error);
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: { html: createErrorMessage(result.error, result.hint) },
      reply_markup: buildInlineKeyboard([
        { text: '📅 Открыть календарь', url: calendarSettingsUrl() },
      ]),
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
    return;
  }

  const reports = await addParticipantsToEvent({
    sourceEventId: result.event_id,
    parsed,
    description,
    telemostLink,
    participants,
    outcomes,
    creatorName: context.creatorName,
  });

  await sendConfirmation(msg, parsed, result.event_id, telemostLink, reports);
  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '✅').catch(() => {});
}

/**
 * Что произошло с каждым упомянутым человеком — ровно то, что покажет карточка.
 */
type ParticipantReport =
  | { kind: 'added'; name: string; notified: boolean }
  | { kind: 'failed'; name: string; reason: string }
  | { kind: 'no_calendar'; name: string }
  | { kind: 'not_found'; name: string };

/**
 * Создаёт копию события в календаре каждого участника и уведомляет его.
 *
 * Копия — полноценное событие в календаре участника, поэтому напоминание
 * придёт ему само: триггер планирует job по каждой строке calendar_events.
 *
 * Ошибка одного участника не останавливает остальных: иначе один сбойный
 * календарь лишал бы создателя события целиком.
 */
async function addParticipantsToEvent(params: {
  sourceEventId: string;
  parsed: ParsedEvent;
  description: string | null;
  telemostLink: string | null;
  participants: Array<{ name: string }>;
  outcomes: ParticipantOutcome[];
  creatorName: string;
}): Promise<ParticipantReport[]> {
  const {
    sourceEventId,
    parsed,
    description,
    telemostLink,
    participants,
    outcomes,
    creatorName,
  } = params;

  const reports: ParticipantReport[] = [];

  for (const outcome of outcomes) {
    if (outcome.kind === 'not_found') {
      reports.push({ kind: 'not_found', name: outcome.name });
      continue;
    }
    if (outcome.kind === 'no_calendar') {
      reports.push({ kind: 'no_calendar', name: outcome.name });
      continue;
    }

    const person = outcome.person;

    const copy = await createCalendarEvent({
      profileId: person.profileId,
      connectionId: person.connectionId!,
      event: {
        title: parsed.title,
        description,
        start_at: parsed.start_at,
        end_at: parsed.end_at,
        reminder_minutes_before: parsed.reminder_minutes_before,
        participants,
        telemost_link: telemostLink,
      },
    });

    if (!copy.ok) {
      console.error(
        `[EventHandler] participant copy failed for ${person.displayName}:`,
        copy.error,
      );
      reports.push({ kind: 'failed', name: outcome.name, reason: copy.error });
      continue;
    }

    // Связь обязательна: без неё копию нельзя будет удалить вместе с
    // исходником, и событие останется в календаре участника навсегда.
    const linked = await linkEventCopy({
      copyEventId: copy.event_id,
      sourceEventId,
    });

    if (!linked.ok) {
      console.error(
        `[EventHandler] link copy failed for ${person.displayName}:`,
        linked.error,
      );
      reports.push({
        kind: 'failed',
        name: outcome.name,
        reason: 'копия создана, но не связана с событием',
      });
      continue;
    }

    const notified = person.telegramId
      ? await notifyParticipant({
          telegramId: person.telegramId,
          creatorName,
          title: parsed.title,
          startAt: parsed.start_at,
        })
      : false;

    reports.push({ kind: 'added', name: outcome.name, notified });
  }

  return reports;
}

/**
 * Описание события для календаря.
 *
 * Участники сюда больше не попадают: каждый из них получает собственное
 * событие в своём календаре, а в описании остаётся только то, что сказал
 * пользователь, и ссылка на созвон.
 */
function buildDescription(
  parsed: ParsedEvent,
  telemostLink: string | null
): string | null {
  const parts: string[] = [];
  if (parsed.description) parts.push(parsed.description);
  if (telemostLink) parts.push(`Созвон: ${telemostLink}`);
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/**
 * Сообщает участнику, что его добавили в событие.
 *
 * Молчание здесь было бы ошибкой: событие появилось в его календаре без его
 * участия, и узнать об этом он должен от бота, а не случайно.
 *
 * `false` — уведомление не доставлено (чаще всего участник ни разу не нажимал
 * /start, и Telegram отвечает 403). Событие при этом уже создано, поэтому
 * неудача уведомления не откатывает добавление.
 */
async function notifyParticipant(params: {
  telegramId: number;
  creatorName: string;
  title: string;
  startAt: string;
}): Promise<boolean> {
  const when = new Date(params.startAt).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: USER_TIME_ZONE,
  });

  const text =
    `👥 <b>${escapeHtml(params.creatorName)}</b> добавил вас в событие ` +
    `«${escapeHtml(params.title)}»\n\n` +
    `📅 ${when}\n\n` +
    'Событие добавлено в ваш календарь.';

  try {
    await sendMessage(BOT_TOKEN!, {
      chat_id: params.telegramId,
      text,
      parse_mode: 'HTML',
    });
    return true;
  } catch (err) {
    console.warn('[EventHandler] participant notification failed:', err);
    return false;
  }
}

/**
 * Сколько символов описания показываем в карточке.
 *
 * Ограничение не косметическое: `sendRichMessage` режет HTML по 4096 символов
 * (`lib/bot.ts`), и длинное описание обрезало бы карточку посреди тега —
 * Telegram отклонил бы сообщение целиком, и пользователь не увидел бы даже
 * подтверждения. В календаре при этом остаётся полный текст (до 5000).
 */
const MAX_CARD_DESCRIPTION = 1000;

/**
 * Обрезает описание для карточки.
 *
 * Режется сырой текст, экранирование — после: иначе срез мог бы прийтись
 * посреди `&amp;` и оставить в сообщении битую сущность.
 */
function clipCardDescription(text: string): string {
  return text.length > MAX_CARD_DESCRIPTION
    ? `${text.slice(0, MAX_CARD_DESCRIPTION - 1)}…`
    : text;
}

/** Строка карточки по одному участнику. */
function formatParticipantReport(report: ParticipantReport): string {
  const name = escapeHtml(report.name);
  switch (report.kind) {
    case 'added':
      return report.notified
        ? `✅ ${name} — добавлен в календарь`
        : `✅ ${name} — добавлен в календарь, уведомление не доставлено`;
    case 'no_calendar':
      return `⚠️ ${name} — у участника нет подключённого календаря`;
    case 'not_found':
      return `❌ ${name} — участник не найден`;
    case 'failed':
      return `❌ ${name} — не удалось добавить: ${escapeHtml(report.reason)}`;
  }
}

/** Отписка об успешном создании события. */
async function sendConfirmation(
  msg: Message,
  parsed: ParsedEvent,
  eventId: string,
  telemostLink: string | null,
  reports: ParticipantReport[]
): Promise<void> {
  const chatId = msg.chat.id;

  // Время — московское: без явной зоны `toLocaleString` берёт зону рантайма
  // (UTC на Vercel), и карточка показывала бы на три часа меньше, чем событие
  // стоит в календаре.
  const startFormatted = new Date(parsed.start_at).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: USER_TIME_ZONE,
  });
  const endFormatted = new Date(parsed.end_at).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: USER_TIME_ZONE,
  });

  const reminderText =
    parsed.reminder_minutes_before === null
      ? 'без напоминания'
      : parsed.reminder_minutes_before >= 1440
        ? 'за 1 день'
        : `за ${parsed.reminder_minutes_before} мин`;

  const lines: string[] = [];
  lines.push('✅ Событие создано');
  lines.push(`📅 <b>${escapeHtml(parsed.title)}</b>`);

  // Описание — сразу под названием: именно там пользователь ищет «зачем это
  // событие». В календарь уходит полный текст, в карточке — обрезанный.
  const description = (parsed.description ?? '').trim();
  if (description) {
    lines.push(escapeHtml(clipCardDescription(description)));
  }

  lines.push(`${startFormatted} — ${endFormatted}`);
  lines.push(`🔔 Напомнить: ${reminderText}`);

  if (reports.length > 0) {
    lines.push('👥 <b>Участники</b>');
    for (const report of reports) {
      lines.push(formatParticipantReport(report));
    }
  }
  if (telemostLink) {
    lines.push(`🔗 Созвон: ${escapeHtml(telemostLink)}`);
  }

  await sendRichMessage(BOT_TOKEN!, {
    chat_id: chatId,
    rich_message: { html: lines.join('\n') },
    // Две полноценные строки: в одном ряду Telegram ужимает «Посмотреть в
    // приложении» до нечитаемого «Посмотреть в при…».
    reply_markup: buildMultiRowInlineKeyboard([
      [
        {
          text: 'Посмотреть в приложении',
          url: miniAppDeepLink(`event_${eventId}`),
        },
      ],
      [
        {
          text: 'Удалить событие',
          callback_data: `event_delete:${eventId}`,
        },
      ],
    ]),
  });
}

/**
 * Подтверждение удаления события.
 *
 * Карточка «Событие создано» с кнопками после удаления не нужна: удаляем её,
 * чтобы в чате осталось только подтверждение. Удалить сообщение можно не
 * всегда — Telegram не даёт удалять сообщения старше 48 часов, — поэтому
 * запасной путь: заменить текст и снять кнопки. Если и это не вышло,
 * подтверждение всё равно уходит отдельным сообщением: молчать после
 * удаления события нельзя.
 */
export async function confirmEventDeletion(params: {
  chatId: number;
  messageId?: number;
  result: { ok: boolean; message: string };
}): Promise<void> {
  const { chatId, messageId, result } = params;

  if (result.ok && messageId) {
    const removed = await deleteMessage(BOT_TOKEN!, {
      chat_id: chatId,
      message_id: messageId,
    })
      .then(() => true)
      .catch((err) => {
        console.warn('[EventHandler] deleteMessage failed:', err);
        return false;
      });

    if (removed) {
      await sendMessage(BOT_TOKEN!, { chat_id: chatId, text: result.message }).catch(() => {});
      return;
    }

    const edited = await editMessageText(BOT_TOKEN!, {
      chat_id: chatId,
      message_id: messageId,
      text: result.message,
      // Явно пустая клавиатура: кнопку «Удалить событие» нельзя оставлять на
      // уже удалённом событии.
      reply_markup: { inline_keyboard: [] },
    })
      .then(() => true)
      .catch((err) => {
        console.warn('[EventHandler] editMessageText failed:', err);
        return false;
      });

    if (edited) return;
  }

  await sendMessage(BOT_TOKEN!, { chat_id: chatId, text: result.message }).catch(() => {});
}

/**
 * Удаляет событие по кнопке.
 *
 * Удаление идёт и в календаре, и в локальном зеркале: оставить только
 * зеркало — значит оставить «событие» в приложении, которого в календаре уже
 * нет.
 *
 * Каскад удаляет ещё и копии в календарях участников: иначе после удаления
 * встречи у создателя она осталась бы висеть у каждого, кого он позвал.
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

  const result = await deleteCalendarEventCascade({ profileId, eventId });
  if (!result.ok) {
    console.error('[EventHandler] calendar delete failed:', result.error);
    return {
      ok: false,
      message: '⚠️ Не удалось удалить событие в календаре.',
    };
  }

  return { ok: true, message: '✅ Событие удалено.' };
}
