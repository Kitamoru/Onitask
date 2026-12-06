// Тесты создания ссылки на созвон.
//
// Главное, что здесь ловится: ошибка не должна превращаться в молчаливый null.
// Именно так и было — статический YANDEX_TELEMOST_OAUTH_TOKEN не был задан,
// функция возвращала null, и пользователь получал карточку без ссылки и без
// объяснения причины.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCallCalendarSync = vi.hoisted(() => vi.fn<any[], any>());

vi.mock('../../src/lib/bot/calendarEvents', () => ({
  callCalendarSync: (action: string, body: any) => mockCallCalendarSync(action, body),
}));

import {
  createTelemostConference,
  telemostFailureText,
  telemostNeedsReauth,
} from '../../src/lib/bot/telemost';

const params = { profileId: 'p1', connectionId: 'c1', title: 'Встреча' };

describe('createTelemostConference', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('зовёт действие create_telemost_conference и возвращает join_url', async () => {
    mockCallCalendarSync.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, join_url: 'https://telemost.yandex.ru/j/1' },
    });

    const result = await createTelemostConference(params);

    expect(mockCallCalendarSync).toHaveBeenCalledWith('create_telemost_conference', {
      profile_id: 'p1',
      provider: 'yandex',
      connection_id: 'c1',
      title: 'Встреча',
    });
    expect(result).toEqual({ ok: true, join_url: 'https://telemost.yandex.ru/j/1' });
  });

  it('отказ Яндекса возвращается с кодом и подсказкой, а не как null', async () => {
    mockCallCalendarSync.mockResolvedValue({
      ok: false,
      status: 502,
      data: { error: 'telemost_forbidden', hint: 'Re-connect the calendar' },
    });

    const result = await createTelemostConference(params);

    expect(result).toEqual({
      ok: false,
      error: 'telemost_forbidden',
      hint: 'Re-connect the calendar',
      status: 502,
    });
  });

  it('ответ без join_url — ошибка, а не пустая ссылка', async () => {
    mockCallCalendarSync.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });

    const result = await createTelemostConference(params);

    expect(result.ok).toBe(false);
  });

  it('сетевой сбой не бросается наружу: событие должно создаться в любом случае', async () => {
    mockCallCalendarSync.mockRejectedValue(new Error('network down'));

    const result = await createTelemostConference(params);

    expect(result).toEqual({ ok: false, error: 'telemost_request_failed' });
  });
});

describe('telemostNeedsReauth', () => {
  it('переподключение нужно только для ошибок прав и токена', () => {
    expect(telemostNeedsReauth('telemost_forbidden')).toBe(true);
    expect(telemostNeedsReauth('telemost_scope_missing')).toBe(true);
    expect(telemostNeedsReauth('token_refresh_failed')).toBe(true);
    expect(telemostNeedsReauth('oauth_tokens_undecryptable')).toBe(true);
    // Разовый сбой переподключением не лечится — кнопка была бы лишней.
    expect(telemostNeedsReauth('telemost_request_failed')).toBe(false);
    expect(telemostNeedsReauth('telemost_api_error')).toBe(false);
  });
});

describe('telemostFailureText', () => {
  it('для каждого известного кода есть понятный текст', () => {
    const codes = [
      'telemost_forbidden',
      'telemost_scope_missing',
      'token_refresh_failed',
      'oauth_tokens_undecryptable',
      'telemost_no_join_url',
      'telemost_bad_response',
      'telemost_request_failed',
      'telemost_api_error',
    ];
    for (const code of codes) {
      expect(telemostFailureText(code).length).toBeGreaterThan(0);
    }
  });

  it('неизвестный код показывается вместе с подсказкой', () => {
    expect(telemostFailureText('telemost_api_error', 'hint')).toBe('telemost_api_error: hint');
  });
});
