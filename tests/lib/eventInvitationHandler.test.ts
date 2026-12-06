// Тесты ответа на приглашение в событие.
//
// Главное, что они держат:
//   1. событие в календаре участника создаётся ЕГО собственным подключением;
//   2. нажать «Принять» может только приглашённый;
//   3. повторное нажатие не создаёт вторую копию;
//   4. сбой записи не «съедает» приглашение — его можно принять ещё раз;
//   5. создатель узнаёт о решении.
//
// Моки: обработчик ходит в БД через eventInvitations и в календарь через
// calendarEvents — оба модуля подменяются целиком, сети в тестах нет.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAnswerCallbackQuery = vi.hoisted(() => vi.fn<any[], any>());
const mockSendMessage = vi.hoisted(() => vi.fn<any[], any>());
const mockEditMessageText = vi.hoisted(() => vi.fn<any[], any>());
const mockResolveProfileId = vi.hoisted(() => vi.fn<any[], any>());
const mockCreateCalendarEvent = vi.hoisted(() => vi.fn<any[], any>());
const mockFindActiveCalendarConnection = vi.hoisted(() => vi.fn<any[], any>());
const mockGetProfileDisplayName = vi.hoisted(() => vi.fn<any[], any>());
const mockLinkEventCopy = vi.hoisted(() => vi.fn<any[], any>());
const mockGetInvitation = vi.hoisted(() => vi.fn<any[], any>());
const mockClaimInvitation = vi.hoisted(() => vi.fn<any[], any>());
const mockReleaseInvitation = vi.hoisted(() => vi.fn<any[], any>());
const mockAttachInvitationCopy = vi.hoisted(() => vi.fn<any[], any>());
const mockGetSourceEvent = vi.hoisted(() => vi.fn<any[], any>());
const mockGetProfileTelegramId = vi.hoisted(() => vi.fn<any[], any>());

vi.mock('../../lib/bot', () => ({
  answerCallbackQuery: (token: any, params: any) => mockAnswerCallbackQuery(token, params),
  sendMessage: (token: any, params: any) => mockSendMessage(token, params) ?? Promise.resolve({}),
  editMessageText: (token: any, params: any) => mockEditMessageText(token, params) ?? Promise.resolve({}),
  escapeHtml: (str: string) => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  buildInlineKeyboard: (buttons: any[]) => ({ inline_keyboard: [buttons] }),
}));

vi.mock('../../src/lib/bot/eventParser', () => ({
  USER_TIME_ZONE: 'Europe/Moscow',
}));

vi.mock('../../src/lib/bot/workspaceResolver', () => ({
  resolveProfileId: (telegramId: number) => mockResolveProfileId(telegramId),
}));

vi.mock('../../src/lib/bot/calendarEvents', () => ({
  createCalendarEvent: (params: any) => mockCreateCalendarEvent(params),
  findActiveCalendarConnection: (profileId: string) =>
    mockFindActiveCalendarConnection(profileId),
  getProfileDisplayName: (profileId: string) => mockGetProfileDisplayName(profileId),
  linkEventCopy: (params: any) => mockLinkEventCopy(params),
}));

vi.mock('../../src/lib/bot/eventInvitations', () => ({
  getInvitation: (id: string) => mockGetInvitation(id),
  claimInvitation: (id: string, status: string) => mockClaimInvitation(id, status),
  releaseInvitation: (id: string) => mockReleaseInvitation(id),
  attachInvitationCopy: (params: any) => mockAttachInvitationCopy(params),
  getSourceEvent: (id: string) => mockGetSourceEvent(id),
  getProfileTelegramId: (id: string) => mockGetProfileTelegramId(id),
}));

vi.mock('../../src/lib/bot/eventHandler', () => ({
  calendarSettingsUrl: () => 'https://t.me/onitaskbot/onitask?startapp=calendar',
  createErrorMessage: (error: string) => `⚠️ Ошибка: ${error}`,
}));

import {
  handleEventInvitationAction,
  parseInvitationCallback,
} from '../../src/lib/bot/eventInvitationHandler';

const invitation = {
  id: 'inv-1',
  sourceEventId: 'evt-source',
  inviterProfileId: 'p-creator',
  inviteeProfileId: 'p-bulat',
  status: 'pending' as const,
  copyEventId: null,
};

const sourceEvent = {
  id: 'evt-source',
  title: 'Встреча',
  description: null,
  start_at: '2026-12-01T15:00:00.000Z',
  end_at: '2026-12-01T16:00:00.000Z',
  reminder_minutes_before: 30,
  participants: [{ name: 'kitamoru' }, { name: 'truebulat' }],
  telemost_link: null,
};

function resetMocks() {
  vi.clearAllMocks();
  mockResolveProfileId.mockResolvedValue('p-bulat');
  mockGetInvitation.mockResolvedValue(invitation);
  mockGetSourceEvent.mockResolvedValue(sourceEvent);
  mockClaimInvitation.mockResolvedValue(true);
  mockReleaseInvitation.mockResolvedValue(undefined);
  mockAttachInvitationCopy.mockResolvedValue(true);
  mockFindActiveCalendarConnection.mockResolvedValue({
    id: 'conn-bulat',
    provider: 'yandex',
    account: 'truebulat',
  });
  mockCreateCalendarEvent.mockResolvedValue({ ok: true, event_id: 'evt-copy' });
  mockLinkEventCopy.mockResolvedValue({ ok: true });
  mockGetProfileDisplayName.mockResolvedValue('truebulat');
  mockGetProfileTelegramId.mockResolvedValue(111);
  mockSendMessage.mockResolvedValue({});
  mockEditMessageText.mockResolvedValue({});
  mockAnswerCallbackQuery.mockResolvedValue(true);
}

function call(action: 'accept' | 'decline', overrides: Record<string, unknown> = {}) {
  return handleEventInvitationAction({
    action,
    invitationId: 'inv-1',
    telegramUserId: 555,
    chatId: 555,
    messageId: 900,
    callbackQueryId: 'cb-1',
    ...overrides,
  });
}

describe('parseInvitationCallback', () => {
  it('разбирает accept и decline', () => {
    expect(parseInvitationCallback('evinv:accept:inv-1')).toEqual({
      action: 'accept',
      invitationId: 'inv-1',
    });
    expect(parseInvitationCallback('evinv:decline:inv-1')).toEqual({
      action: 'decline',
      invitationId: 'inv-1',
    });
  });

  it('чужой префикс и битый формат не разбираются', () => {
    expect(parseInvitationCallback('ra:approve:x')).toBeNull();
    expect(parseInvitationCallback('evinv:maybe:inv-1')).toBeNull();
    expect(parseInvitationCallback('evinv:accept')).toBeNull();
  });
});

describe('принятие приглашения', () => {
  beforeEach(resetMocks);

  it('создаёт событие в календаре ПРИГЛАШЁННОГО и уведомляет создателя', async () => {
    await call('accept');

    // Событие создаётся подключением приглашённого, а не создателя.
    expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
    const params = mockCreateCalendarEvent.mock.calls[0][0];
    expect(params.profileId).toBe('p-bulat');
    expect(params.connectionId).toBe('conn-bulat');
    expect(params.event.title).toBe('Встреча');

    // Копия связана с исходником — иначе её не удалить каскадом.
    expect(mockLinkEventCopy).toHaveBeenCalledWith({
      copyEventId: 'evt-copy',
      sourceEventId: 'evt-source',
    });
    expect(mockAttachInvitationCopy).toHaveBeenCalledWith({
      invitationId: 'inv-1',
      copyEventId: 'evt-copy',
    });

    // Кнопки с приглашения сняты.
    const edit = mockEditMessageText.mock.calls[0][1];
    expect(edit.message_id).toBe(900);
    expect(edit.reply_markup).toEqual({ inline_keyboard: [] });
    expect(edit.text).toContain('добавлено в ваш календарь');

    // Отбивка создателю.
    const notify = mockSendMessage.mock.calls[0][1];
    expect(notify.chat_id).toBe(111);
    expect(notify.text).toContain('принято');
  });

  it('кнопка не висит: answerCallbackQuery вызывается', async () => {
    await call('accept');
    // Токен в тестах не задан (undefined), поэтому проверяем только параметры.
    expect(mockAnswerCallbackQuery.mock.calls[0][1]).toMatchObject({
      callback_query_id: 'cb-1',
    });
  });

  it('повторное нажатие не создаёт вторую копию', async () => {
    // Статус уже принят: запись не делается.
    mockGetInvitation.mockResolvedValue({ ...invitation, status: 'accepted' });

    await call('accept');

    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    expect(mockAnswerCallbackQuery.mock.calls[0][1]).toMatchObject({
      show_alert: true,
      text: 'Вы уже приняли это приглашение.',
    });
  });

  it('чужой человек нажать не может', async () => {
    mockResolveProfileId.mockResolvedValue('p-someone-else');

    await call('accept');

    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    expect(mockClaimInvitation).not.toHaveBeenCalled();
    expect(mockAnswerCallbackQuery.mock.calls[0][1]).toMatchObject({
      text: 'Это приглашение не для вас.',
    });
  });

  it('без календаря приглашение остаётся в силе', async () => {
    mockFindActiveCalendarConnection.mockResolvedValue(null);

    await call('accept');

    expect(mockClaimInvitation).not.toHaveBeenCalled();
    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    // Участнику уходит подсказка со ссылкой на подключение.
    const hint = mockSendMessage.mock.calls[0][1];
    expect(hint.reply_markup.inline_keyboard[0][0].url).toContain('startapp=calendar');
  });

  it('сбой записи возвращает приглашение в pending и не радует создателя', async () => {
    mockCreateCalendarEvent.mockResolvedValue({
      ok: false,
      error: 'caldav_auth_failed_401',
    });

    await call('accept');

    expect(mockReleaseInvitation).toHaveBeenCalledWith('inv-1');
    expect(mockAttachInvitationCopy).not.toHaveBeenCalled();
    // Кнопки на сообщении остаются: участник починит пароль и нажмёт ещё раз.
    expect(mockEditMessageText).not.toHaveBeenCalled();
    const notice = mockSendMessage.mock.calls[0][1];
    expect(notice.text).toContain('осталось в силе');
  });

  it('если статус забрал другой вызов — записи не будет', async () => {
    mockClaimInvitation.mockResolvedValue(false);

    await call('accept');

    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    expect(mockAnswerCallbackQuery.mock.calls[0][1]).toMatchObject({
      text: 'Уже обработано.',
    });
  });
});

describe('отклонение приглашения', () => {
  beforeEach(resetMocks);

  it('ничего не пишет в календарь и сообщает создателю', async () => {
    await call('decline');

    expect(mockClaimInvitation).toHaveBeenCalledWith('inv-1', 'declined');
    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();

    const edit = mockEditMessageText.mock.calls[0][1];
    expect(edit.text).toContain('отклонили приглашение');
    expect(edit.reply_markup).toEqual({ inline_keyboard: [] });

    const notify = mockSendMessage.mock.calls[0][1];
    expect(notify.chat_id).toBe(111);
    expect(notify.text).toContain('отклонено');
  });

  it('удалённое событие: отвечать не на что', async () => {
    mockGetInvitation.mockResolvedValue(null);

    await call('decline');

    expect(mockClaimInvitation).not.toHaveBeenCalled();
    expect(mockAnswerCallbackQuery.mock.calls[0][1]).toMatchObject({
      text: 'Приглашение не найдено или событие удалено.',
    });
  });
});
