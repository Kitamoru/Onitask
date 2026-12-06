// Тесты хендлера /event — реальный вызов, без сети.
//
// Регрессии, которые этот файл ловит:
//   1. Без подключённого календаря событие НЕ создаётся: хендлер обязан
//      сказать «подключите календарь» и не создать локальную запись. Раньше
//      создавалась запись provider='manual' — событие, которого нет ни в одном
//      календаре;
//   2. Нажатие кнопки /event без текста включает режим ожидания описания
//      события, и следующее сообщение уходит в календарь, а не в черновик
//      задачи с предложением выбрать доску;
//   3. Подтверждение содержит ссылку на событие в приложении.
//
// Моки: eventHandler создаёт Supabase-клиент на уровне модуля, поэтому без
// мока '@supabase/supabase-js' импорт падает.

// Зону рантайма закрепить нельзя: присваивание `process.env.TZ` внутри воркера
// vitest не меняет зону V8 (проверено пробой). Поэтому проверка времени в
// карточке смотрит на аргумент форматирования, а не только на готовую строку.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSendRichMessage = vi.hoisted(() => vi.fn<any[], any>());
const mockSendChatAction = vi.hoisted(() => vi.fn<any[], any>());
const mockSetMessageReaction = vi.hoisted(() => vi.fn<any[], any>());
const mockSendMessage = vi.hoisted(() => vi.fn<any[], any>());
const mockEditMessageText = vi.hoisted(() => vi.fn<any[], any>());
const mockDeleteMessage = vi.hoisted(() => vi.fn<any[], any>());
const mockParseEventFromText = vi.hoisted(() => vi.fn<any[], any>());
const mockCreateCalendarEvent = vi.hoisted(() => vi.fn<any[], any>());
const mockDeleteCalendarEvent = vi.hoisted(() => vi.fn<any[], any>());
const mockDeleteCalendarEventCascade = vi.hoisted(() => vi.fn<any[], any>());
const mockFindActiveCalendarConnection = vi.hoisted(() => vi.fn<any[], any>());
const mockGetProfileDisplayName = vi.hoisted(() => vi.fn<any[], any>());
const mockWarmCalendarDiscovery = vi.hoisted(() => vi.fn<any[], any>());
const mockLinkEventCopy = vi.hoisted(() => vi.fn<any[], any>());
const mockLoadEventRoster = vi.hoisted(() => vi.fn<any[], any>());
const mockCreateInvitation = vi.hoisted(() => vi.fn<any[], any>());
const mockSaveInvitationMessage = vi.hoisted(() => vi.fn<any[], any>());
const mockSetPendingMode = vi.hoisted(() => vi.fn<any[], any>());
const mockTranscribeTelegramVoice = vi.hoisted(() => vi.fn<any[], any>());
const mockCreateTelemostConference = vi.hoisted(() => vi.fn<any[], any>());

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            limit: async () => ({ data: [], error: null }),
          }),
        }),
      }),
      insert: () => ({
        select: () => ({
          single: async () => ({
            data: { id: 'evt-1' },
            error: null,
          }),
        }),
      }),
    }),
  }),
}));

vi.mock('../../lib/bot', () => ({
  sendRichMessage: (token: any, options: any) =>
    mockSendRichMessage(token, options) ?? Promise.resolve(undefined),
  sendChatAction: (token: any, options: any) =>
    mockSendChatAction(token, options) ?? Promise.resolve(undefined),
  setMessageReaction: (token: any, chatId: any, messageId: any, reaction: any) =>
    mockSetMessageReaction(token, chatId, messageId, reaction) ??
    Promise.resolve(undefined),
  escapeHtml: (str: string) =>
    str
      .replace(/&/g, '\x26amp\x3B')
      .replace(/</g, '\x26lt\x3B')
      .replace(/>/g, '\x26gt\x3B'),
  miniAppDeepLink: (startParam?: string) =>
    startParam
      ? `https://t.me/onitaskbot/onitask?startapp=${startParam}`
      : 'https://t.me/onitaskbot/onitask',
  buildInlineKeyboard: (buttons: any[]) => ({ inline_keyboard: [buttons] }),
  buildMultiRowInlineKeyboard: (rows: any[][]) => ({ inline_keyboard: rows }),
  // confirmEventDeletion ждёт промисы: `.then(...).catch(...)` на undefined упал бы.
  sendMessage: (token: any, params: any) =>
    mockSendMessage(token, params) ?? Promise.resolve({}),
  editMessageText: (token: any, params: any) =>
    mockEditMessageText(token, params) ?? Promise.resolve({}),
  deleteMessage: (token: any, params: any) =>
    mockDeleteMessage(token, params) ?? Promise.resolve(true),
}));

vi.mock('../../src/lib/bot/eventParser', () => ({
  parseEventFromText: (input: any, roster: any) =>
    mockParseEventFromText(input, roster),
  // Константа зоны приходит из того же модуля — без неё карточка форматировала
  // бы время с timeZone: undefined, то есть в зоне рантайма.
  USER_TIME_ZONE: 'Europe/Moscow',
}));

// Мокается только сетевой вызов: тексты причин и признак «нужно
// переподключение» берутся настоящие, иначе тест проверял бы сам мок.
vi.mock('../../src/lib/bot/telemost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/bot/telemost')>();
  return {
    ...actual,
    createTelemostConference: (params: any) => mockCreateTelemostConference(params),
  };
});

vi.mock('../../src/lib/bot/workspaceResolver', () => ({
  resolveProfileId: async () => 'profile-uuid',
}));

vi.mock('../../src/lib/bot/eventRoster', () => ({
  loadEventRoster: (profileId: string) => mockLoadEventRoster(profileId),
}));

vi.mock('../../src/lib/bot/eventInvitations', () => ({
  createInvitation: (params: any) => mockCreateInvitation(params),
  saveInvitationMessage: (params: any) => mockSaveInvitationMessage(params),
}));

vi.mock('../../src/lib/bot/calendarEvents', () => ({
  createCalendarEvent: (params: any) => mockCreateCalendarEvent(params),
  deleteCalendarEvent: (params: any) => mockDeleteCalendarEvent(params),
  deleteCalendarEventCascade: (params: any) =>
    mockDeleteCalendarEventCascade(params),
  findActiveCalendarConnection: (profileId: string) =>
    mockFindActiveCalendarConnection(profileId),
  getProfileDisplayName: (profileId: string) =>
    mockGetProfileDisplayName(profileId),
  linkEventCopy: (params: any) => mockLinkEventCopy(params),
  warmCalendarDiscovery: (params: any) => mockWarmCalendarDiscovery(params),
}));

vi.mock('../../src/lib/bot/voiceTranscribe', () => ({
  transcribeTelegramVoice: (fileId: string) => mockTranscribeTelegramVoice(fileId),
}));

vi.mock('../../src/lib/bot/pendingMode', () => ({
  setPendingMode: (chatId: number, userId: string, mode: string) =>
    mockSetPendingMode(chatId, userId, mode),
}));

import {
  handleEventCommand,
  handlePendingEvent,
  confirmEventDeletion,
} from '../../src/lib/bot/eventHandler';
import type { Message } from '../../types/telegram';

const textMsg = {
  message_id: 1,
  date: 0,
  chat: { id: 42, type: 'private' },
  from: { id: 7, is_bot: false, first_name: 'Test' },
  text: 'Встреча с Иваном',
} as unknown as Message;

const voiceMsg = {
  message_id: 2,
  date: 0,
  chat: { id: 42, type: 'private' },
  from: { id: 7, is_bot: false, first_name: 'Test' },
  voice: { file_id: 'voice-1', duration: 5 },
} as unknown as Message;

function lastHtml(): string {
  const calls = mockSendRichMessage.mock.calls;
  const last = calls[calls.length - 1];
  return last?.[1]?.rich_message?.html ?? '';
}

const parsedEvent = {
  title: 'Встреча с Иваном',
  description: null,
  start_at: '2026-12-01T15:00:00.000Z',
  end_at: '2026-12-01T16:00:00.000Z',
  reminder_minutes_before: 30,
  participants: [],
  create_telemost: false,
};

function resetMocks() {
  vi.clearAllMocks();
  mockParseEventFromText.mockResolvedValue(parsedEvent);
  mockCreateCalendarEvent.mockResolvedValue({ ok: true, event_id: 'evt-1' });
  mockFindActiveCalendarConnection.mockResolvedValue({
    id: 'conn-1',
    provider: 'yandex',
    account: 'user@example.com',
  });
  // По умолчанию у пользователя нет коллег: старые тесты проверяют карточку
  // без участников и не должны зависеть от списка людей.
  mockLoadEventRoster.mockResolvedValue({ people: [], contexts: [] });
  mockGetProfileDisplayName.mockResolvedValue('kitamoru');
  mockLinkEventCopy.mockResolvedValue({ ok: true });
  mockWarmCalendarDiscovery.mockResolvedValue(undefined);
  mockCreateInvitation.mockResolvedValue({ ok: true, id: 'inv-1' });
  mockSaveInvitationMessage.mockResolvedValue(undefined);
  mockSendMessage.mockResolvedValue({ message_id: 500 });
  mockCreateTelemostConference.mockResolvedValue({
    ok: true,
    join_url: 'https://telemost.yandex.ru/j/test',
  });
}

describe('confirmEventDeletion', () => {
  const OK = { ok: true, message: '✅ Событие удалено.' };
  const FAIL = { ok: false, message: '⚠️ Не удалось удалить событие.' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDeleteMessage.mockResolvedValue(true);
    mockEditMessageText.mockResolvedValue({});
    mockSendMessage.mockResolvedValue({});
  });

  it('удаляет карточку события и оставляет в чате только подтверждение', async () => {
    await confirmEventDeletion({ chatId: 42, messageId: 100, result: OK });

    // Токен в тестах не задан (undefined), поэтому проверяем только параметры.
    expect(mockDeleteMessage.mock.calls[0][1]).toEqual({
      chat_id: 42,
      message_id: 100,
    });
    expect(mockSendMessage.mock.calls[0][1]).toEqual({
      chat_id: 42,
      text: OK.message,
    });
    expect(mockEditMessageText).not.toHaveBeenCalled();
  });

  it('если удалить нельзя (сообщение старше 48 ч) — снимает кнопки и пишет подтверждение в карточку', async () => {
    mockDeleteMessage.mockRejectedValue(new Error("message can't be deleted"));

    await confirmEventDeletion({ chatId: 42, messageId: 100, result: OK });

    expect(mockEditMessageText).toHaveBeenCalledTimes(1);
    const params = mockEditMessageText.mock.calls[0][1];
    expect(params.message_id).toBe(100);
    expect(params.text).toBe(OK.message);
    // Кнопку «Удалить событие» нельзя оставлять на уже удалённом событии.
    expect(params.reply_markup).toEqual({ inline_keyboard: [] });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('если и удалить, и отредактировать не вышло — подтверждение всё равно уходит', async () => {
    mockDeleteMessage.mockRejectedValue(new Error('x'));
    mockEditMessageText.mockRejectedValue(new Error('y'));

    await confirmEventDeletion({ chatId: 42, messageId: 100, result: OK });

    expect(mockSendMessage.mock.calls[0][1]).toEqual({
      chat_id: 42,
      text: OK.message,
    });
  });

  it('событие удалить не удалось — карточка с кнопками остаётся для повтора', async () => {
    await confirmEventDeletion({ chatId: 42, messageId: 100, result: FAIL });

    expect(mockDeleteMessage).not.toHaveBeenCalled();
    expect(mockEditMessageText).not.toHaveBeenCalled();
    expect(mockSendMessage.mock.calls[0][1]).toEqual({
      chat_id: 42,
      text: FAIL.message,
    });
  });
});

describe('handleEventCommand: календарь обязателен', () => {
  beforeEach(resetMocks);

  it('без подключённого календаря событие НЕ создаётся', async () => {
    // Ключевое требование: без интеграции нет ни локальной записи, ни
    // события. Раньше здесь создавалась запись provider='manual'.
    mockFindActiveCalendarConnection.mockResolvedValue(null);

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    expect(mockParseEventFromText).not.toHaveBeenCalled();
    expect(lastHtml()).toContain('подключите календарь');
  });

  it('событие уходит в подключённый календарь', async () => {
    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateCalendarEvent.mock.calls[0][0]).toMatchObject({
      profileId: 'profile-uuid',
      connectionId: 'conn-1',
    });
    expect(lastHtml()).toContain('✅ Событие создано');
  });

  it('ссылка «Посмотреть в приложении» ведёт на namespace event_', async () => {
    await handleEventCommand(textMsg, 'Встреча с Иваном');

    const calls = mockSendRichMessage.mock.calls;
    const last = calls[calls.length - 1];
    const url = last?.[1]?.reply_markup?.inline_keyboard?.[0]?.[0]?.url;
    expect(url).toBe('https://t.me/onitaskbot/onitask?startapp=event_evt-1');
  });

  it('кнопки подтверждения — два полных ряда, без эмодзи', async () => {
    // В одном ряду Telegram сжимал «Посмотреть в приложении» до нечитаемого
    // «Посмотреть в при…», а эмодзи выбивались из остальных кнопок бота.
    await handleEventCommand(textMsg, 'Встреча с Иваном');

    const calls = mockSendRichMessage.mock.calls;
    const keyboard = calls[calls.length - 1]?.[1]?.reply_markup?.inline_keyboard;

    expect(keyboard).toHaveLength(2);
    expect(keyboard[0]).toHaveLength(1);
    expect(keyboard[1]).toHaveLength(1);
    expect(keyboard[0][0].text).toBe('Посмотреть в приложении');
    expect(keyboard[1][0].text).toBe('Удалить событие');
    expect(keyboard[1][0].callback_data).toBe('event_delete:evt-1');

    for (const row of keyboard) {
      for (const button of row) {
        expect(/\p{Extended_Pictographic}/u.test(button.text)).toBe(false);
      }
    }
  });

  it('голос распознаётся и уходит в календарь', async () => {
    mockTranscribeTelegramVoice.mockResolvedValue('Встреча с Иваном завтра');

    await handleEventCommand(voiceMsg, '');

    expect(mockTranscribeTelegramVoice).toHaveBeenCalledWith('voice-1');
    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
  });

  it('напоминание null = «без напоминания»', async () => {
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      reminder_minutes_before: null,
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');
    expect(lastHtml()).toContain('без напоминания');
  });

  it('описание события выводится под названием в рамке blockquote', async () => {
    // Пользователи диктуют «зачем это событие» — описание уже уходит в
    // календарь, но в карточке бота его не было. Формат тот же, что у описания
    // в карточке задачи (lib/bot.ts, renderTaskCardBody).
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: 'Обсудить смету и сроки',
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    const lines = lastHtml().split('\n');
    expect(lines[1]).toContain('Встреча с Иваном');
    expect(lines[2]).toBe('<blockquote>Обсудить смету и сроки</blockquote>');
  });

  it('описание экранируется: HTML из текста не должен ломать разметку', async () => {
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: 'Смета <b>важна</b> & сроки',
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    // Теги шаблона печатаются как есть, экранируется только содержимое.
    expect(lastHtml()).toContain(
      '<blockquote>Смета &lt;b&gt;важна&lt;/b&gt; &amp; сроки</blockquote>',
    );
  });

  it('описание, совпадающее с названием, не печатается дважды', async () => {
    // Модель может вернуть в description тот же текст, что и в title —
    // карточка не должна показывать его жирной строкой и в blockquote.
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: 'Встреча с Иваном',
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(lastHtml()).not.toContain('<blockquote>');
  });

  it('без описания лишней пустой строки нет', async () => {
    // parsedEvent.description = null — карточка обязана остаться прежней.
    await handleEventCommand(textMsg, 'Встреча с Иваном');

    const lines = lastHtml().split('\n');
    expect(lines[2]).not.toBe('');
    expect(lines[2]).toContain('—');
  });

  it('длинное описание обрезается, чтобы карточка не упёрлась в лимит Telegram', async () => {
    // sendRichMessage режет HTML по 4096 символов: без обрезки длинное
    // описание срезало бы карточку посреди тега, и Telegram отклонил бы её.
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: 'я'.repeat(2000),
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    const descriptionLine = lastHtml().split('\n')[2];
    expect(descriptionLine.startsWith('<blockquote>')).toBe(true);
    expect(descriptionLine.endsWith('</blockquote>')).toBe(true);
    // Внутри рамки — не длиннее лимита карточки (1000 символов).
    const inner = descriptionLine.slice('<blockquote>'.length, -'</blockquote>'.length);
    expect(inner.length).toBeLessThanOrEqual(1000);
    expect(inner.endsWith('…')).toBe(true);
  });

  it('успех подтверждается реакцией ✅', async () => {
    await handleEventCommand(textMsg, 'Встреча с Иваном');
    // setMessageReaction(token, chat_id, message_id, reaction) — эмодзи 4-й.
    const reactions = mockSetMessageReaction.mock.calls.map((c) => c[3]);
    expect(reactions).toContain('✅');
  });

  it('время в карточке форматируется с явной зоной Europe/Moscow', async () => {
    // На московской машине сломанный код тоже показал бы 18:00, поэтому ловим
    // по аргументу вызова: зона обязана быть передана явно.
    const spy = vi.spyOn(Date.prototype, 'toLocaleString');

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    const options = spy.mock.calls[0][1] as Intl.DateTimeFormatOptions;
    expect(options.timeZone).toBe('Europe/Moscow');
    spy.mockRestore();
  });

  it('в карточке время московское: 15:00 UTC = 18:00 МСК', async () => {
    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(lastHtml()).toContain('18:00');
  });
});

describe('handleEventCommand: созвон', () => {
  beforeEach(resetMocks);

  it('ссылка на созвон попадает и в событие, и в карточку', async () => {
    mockParseEventFromText.mockResolvedValue({ ...parsedEvent, create_telemost: true });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(mockCreateTelemostConference).toHaveBeenCalledWith({
      profileId: 'profile-uuid',
      connectionId: 'conn-1',
      title: 'Встреча с Иваном',
    });
    expect(mockCreateCalendarEvent.mock.calls[0][0].event.telemost_link).toBe(
      'https://telemost.yandex.ru/j/test'
    );
    expect(lastHtml()).toContain('https://telemost.yandex.ru/j/test');
  });

  it('если созвон не создан — событие всё равно создаётся, а карточка объясняет причину', async () => {
    // Раньше ссылка молча не создавалась (не был задан токен), и пользователь
    // видел карточку без ссылки и без объяснения.
    mockParseEventFromText.mockResolvedValue({ ...parsedEvent, create_telemost: true });
    mockCreateTelemostConference.mockResolvedValue({
      ok: false,
      error: 'telemost_forbidden',
      status: 502,
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateCalendarEvent.mock.calls[0][0].event.telemost_link).toBeNull();
    expect(lastHtml()).toContain('Созвон не создан');

    // Не хватает скоупа — значит, нужна кнопка переподключения календаря.
    const keyboard =
      mockSendRichMessage.mock.calls.at(-1)?.[1]?.reply_markup?.inline_keyboard;
    expect(keyboard).toHaveLength(3);
    expect(keyboard[2][0].url).toContain('startapp=calendar');
  });

  it('сетевой сбой не отменяет событие и не зовёт переподключаться', async () => {
    mockParseEventFromText.mockResolvedValue({ ...parsedEvent, create_telemost: true });
    mockCreateTelemostConference.mockResolvedValue({
      ok: false,
      error: 'telemost_request_failed',
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(lastHtml()).toContain('Созвон не создан');
    const keyboard =
      mockSendRichMessage.mock.calls.at(-1)?.[1]?.reply_markup?.inline_keyboard;
    expect(keyboard).toHaveLength(2);
  });
});

describe('handleEventCommand: режим ожидания описания', () => {
  beforeEach(resetMocks);

  it('/event без текста включает режим ожидания события', async () => {
    await handleEventCommand(textMsg, '');

    expect(mockSetPendingMode).toHaveBeenCalledWith(42, 'profile-uuid', 'event');
    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    expect(lastHtml()).toContain('пришлите текст или голосовое');
  });

  it('следующее сообщение уходит в календарь, а не в задачу', async () => {
    // Регрессия: описание события уезжало в черновик задачи, и бот
    // предлагал «Выберите доску».
    await handlePendingEvent(textMsg);

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(mockSetPendingMode).not.toHaveBeenCalled();
  });

  it('голос в режиме ожидания распознаётся', async () => {
    mockTranscribeTelegramVoice.mockResolvedValue('Встреча завтра');

    await handlePendingEvent(voiceMsg);

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
  });
});

describe('handleEventCommand: участники', () => {
  const bulat = {
    profileId: 'p-bulat',
    displayName: 'truebulat',
    telegramId: 555,
    connectionId: 'conn-bulat',
  };
  const elenaNoCalendar = {
    profileId: 'p-elena',
    displayName: 'elena_gordok',
    telegramId: 777,
    connectionId: null,
  };

  beforeEach(resetMocks);

  it('распознанный коллега получает приглашение, в его календарь ничего не пишется', async () => {
    // Главное отличие нового флоу: запись в чужой календарь не делается вообще.
    // Событие появится там только после согласия участника и его собственными
    // учётными данными.
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [{ name: 'truebulat' }],
    });
    mockCreateCalendarEvent.mockResolvedValue({ ok: true, event_id: 'evt-source' });

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    // Только событие создателя.
    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(mockLinkEventCopy).not.toHaveBeenCalled();

    expect(mockCreateInvitation).toHaveBeenCalledWith({
      sourceEventId: 'evt-source',
      inviterProfileId: 'profile-uuid',
      inviteeProfileId: 'p-bulat',
    });

    // Приглашение уходит в личный чат участника с кнопками ответа.
    const invite = mockSendMessage.mock.calls[0][1];
    expect(invite.chat_id).toBe(555);
    expect(invite.text).toContain('приглашает вас в событие');

    const buttons = invite.reply_markup.inline_keyboard[0];
    expect(buttons[0].callback_data).toBe('evinv:accept:inv-1');
    expect(buttons[1].callback_data).toBe('evinv:decline:inv-1');

    // callback_data должен укладываться в лимит Telegram (64 байта).
    for (const button of buttons) {
      expect(Buffer.byteLength(button.callback_data, 'utf8')).toBeLessThanOrEqual(64);
    }

    // id сообщения запоминается, чтобы после ответа снять кнопки.
    expect(mockSaveInvitationMessage).toHaveBeenCalledWith({
      invitationId: 'inv-1',
      chatId: 555,
      messageId: 500,
    });

    expect(lastHtml()).toContain('truebulat — приглашение отправлено');
  });

  it('описание события уходит в приглашение в рамке blockquote', async () => {
    // Приглашённый должен понимать, зачем его зовут, а не только когда.
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: 'Обсудить смету <b>и</b> сроки',
      participants: [{ name: 'truebulat' }],
    });

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    const invite = mockSendMessage.mock.calls[0][1];
    expect(invite.parse_mode).toBe('HTML');
    expect(invite.text).toContain(
      '<blockquote>Обсудить смету &lt;b&gt;и&lt;/b&gt; сроки</blockquote>',
    );
  });

  it('без описания в приглашении рамки нет', async () => {
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: null,
      participants: [{ name: 'truebulat' }],
    });

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    const invite = mockSendMessage.mock.calls[0][1];
    expect(invite.text).not.toContain('<blockquote>');
    expect(invite.text).toContain('приглашает вас в событие');
  });

  it('описание, совпадающее с названием, в приглашении не дублируется', async () => {
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      description: parsedEvent.title,
      participants: [{ name: 'truebulat' }],
    });

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    expect(mockSendMessage.mock.calls[0][1].text).not.toContain('<blockquote>');
  });

  it('в список участников попадает и создатель, и коллеги', async () => {
    // Без создателя участник получал бы напоминание «Участники: truebulat» и
    // не знал бы, кто его позвал.
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [{ name: 'truebulat' }],
    });
    mockCreateCalendarEvent.mockResolvedValue({ ok: true, event_id: 'evt-source' });

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    const expected = [{ name: 'kitamoru' }, { name: 'truebulat' }];
    expect(mockCreateCalendarEvent.mock.calls[0][0].event.participants).toEqual(expected);
  });

  it('участник без календаря тоже получает приглашение — с кнопкой подключения', async () => {
    mockLoadEventRoster.mockResolvedValue({
      people: [elenaNoCalendar],
      contexts: [],
    });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [{ name: 'elena_gordok' }],
    });

    await handleEventCommand(textMsg, 'Встреча с Еленой');

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateInvitation).toHaveBeenCalled();

    const keyboard = mockSendMessage.mock.calls[0][1].reply_markup.inline_keyboard;
    expect(keyboard[1][0].url).toContain('startapp=calendar');
    expect(lastHtml()).toContain('календарь не подключён');
  });

  it('нераспознанное имя — «участник не найден», событие всё равно создаётся', async () => {
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [{ name: 'Иван' }],
    });

    await handleEventCommand(textMsg, 'Встреча с Иваном');

    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    expect(lastHtml()).toContain('участник не найден');
    // В календарь нераспознанное имя не попадает вовсе — там только создатель.
    expect(mockCreateCalendarEvent.mock.calls[0][0].event.participants).toEqual([
      { name: 'kitamoru' },
    ]);
  });

  it('недоставленное приглашение не мешает остальным', async () => {
    // Telegram отвечает 403, если участник ни разу не нажимал /start. Событие у
    // создателя уже создано, поэтому сбой уведомления ничего не откатывает.
    mockLoadEventRoster.mockResolvedValue({
      people: [bulat, { ...elenaNoCalendar, connectionId: 'conn-elena' }],
      contexts: [],
    });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [{ name: 'truebulat' }, { name: 'elena_gordok' }],
    });
    mockSendMessage
      .mockRejectedValueOnce(new Error('403 Forbidden'))
      .mockResolvedValueOnce({ message_id: 501 });

    await handleEventCommand(textMsg, 'Встреча с Булатом и Еленой');

    expect(mockCreateInvitation).toHaveBeenCalledTimes(2);
    expect(lastHtml()).toContain('truebulat — приглашение не доставлено');
    expect(lastHtml()).toContain('elena_gordok — приглашение отправлено');
  });

  it('участники не пишутся в описание события', async () => {
    // Раньше имена шли в описание, потому что в календарь провайдера их было
    // некуда записать. Теперь каждый участник получает приглашение.
    mockLoadEventRoster.mockResolvedValue({ people: [bulat], contexts: [] });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [{ name: 'truebulat' }],
    });

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    expect(mockCreateCalendarEvent.mock.calls[0][0].event.description).toBeNull();
  });

  it('парсер получает список людей и описания досок', async () => {
    const roster = {
      people: [bulat],
      contexts: [{ workspaceName: 'ОниДизайн', context: '@truebulat = Булат' }],
    };
    mockLoadEventRoster.mockResolvedValue(roster);

    await handleEventCommand(textMsg, 'Встреча с Булатом');

    expect(mockParseEventFromText.mock.calls[0][1]).toEqual(roster);
  });

  it('три упомянутых участника получают три приглашения', async () => {
    // Ограничение «только один приглашённый» жило в промпте: модель возвращала
    // первого упомянутого человека. Хендлер обязан разослать приглашения всем.
    const leo = {
      profileId: 'p-leo',
      displayName: 'leo07081980',
      telegramId: 888,
      connectionId: 'conn-leo',
    };
    mockLoadEventRoster.mockResolvedValue({
      people: [bulat, { ...elenaNoCalendar, connectionId: 'conn-elena' }, leo],
      contexts: [],
    });
    mockParseEventFromText.mockResolvedValue({
      ...parsedEvent,
      participants: [
        { name: 'truebulat' },
        { name: 'elena_gordok' },
        { name: 'leo07081980' },
      ],
    });

    await handleEventCommand(textMsg, 'Созвон с Булатом, Еленой и Лёвой');

    expect(mockCreateInvitation).toHaveBeenCalledTimes(3);
    expect(mockCreateInvitation.mock.calls.map((call) => call[0].inviteeProfileId)).toEqual([
      'p-bulat',
      'p-elena',
      'p-leo',
    ]);

    // В календарь уходят создатель и все трое — в порядке упоминания.
    expect(mockCreateCalendarEvent.mock.calls[0][0].event.participants).toEqual([
      { name: 'kitamoru' },
      { name: 'truebulat' },
      { name: 'elena_gordok' },
      { name: 'leo07081980' },
    ]);

    const html = lastHtml();
    expect(html).toContain('truebulat — приглашение отправлено');
    expect(html).toContain('elena_gordok — приглашение отправлено');
    expect(html).toContain('leo07081980 — приглашение отправлено');
  });

  it('прогрев discovery запускается с подключением пользователя', async () => {
    // Путь календаря — самая медленная часть записи, и узнать его можно, пока
    // модель разбирает текст. Если прогрев не успел, create_event сделает
    // discovery сам.
    await handleEventCommand(textMsg, 'Встреча с Булатом');

    expect(mockWarmCalendarDiscovery).toHaveBeenCalledWith({
      profileId: 'profile-uuid',
      connectionId: 'conn-1',
    });
  });
});
