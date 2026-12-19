/**
 * Обработчик команды /chat (src/lib/bot/chatHandler.ts).
 *
 * Мокаются клиент БД и Telegram-сервис; проверяется реальная логика
 * разрешения на привязку.
 *
 * Ключевой инвариант: кнопку привязки в группе видит любой участник, поэтому
 * право проверяется В МОМЕНТ нажатия, а не только когда бот показал кнопки.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown>;
type Call =
  | { op: 'eq'; table: string; column: string; value: unknown }
  | { op: 'in'; table: string; column: string; values: unknown[] }
  | { op: 'upsert'; table: string; row: Row; options?: { onConflict?: string } };

const { state, fakeClient, telegram } = vi.hoisted(() => {
  const state = {
    rows: {} as Record<string, Row[]>,
    single: {} as Record<string, Row | null>,
    errors: {} as Record<string, { message: string } | null>,
    calls: [] as Call[],
  };

  const fakeClient = {
    from: (table: string) => {
      const self: Record<string, unknown> = {};
      self.select = () => self;
      self.eq = (column: string, value: unknown) => {
        state.calls.push({ op: 'eq', table, column, value });
        return self;
      };
      self.in = (column: string, values: unknown[]) => {
        state.calls.push({ op: 'in', table, column, values });
        return self;
      };
      self.order = () => self;
      self.upsert = (row: Row, options?: { onConflict?: string }) => {
        state.calls.push({ op: 'upsert', table, row, options });
        return Promise.resolve({ error: state.errors[table] ?? null });
      };
      self.delete = () => self;
      self.maybeSingle = async () => ({
        data: state.single[table] ?? null,
        error: state.errors[table] ?? null,
      });
      self.then = (
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) =>
        Promise.resolve({
          data: state.rows[table] ?? [],
          error: state.errors[table] ?? null,
        }).then(onFulfilled, onRejected);
      return self;
    },
  };

  const telegram = {
    sendMessage: vi.fn(async (..._args: any[]) => ({})),
    answerCallbackQuery: vi.fn(async (..._args: any[]) => true),
    editMessageText: vi.fn(async (..._args: any[]) => true),
    escapeHtml: (s: string) => s,
  };

  return { state, fakeClient, telegram };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

vi.mock('../../lib/bot', () => telegram);

import {
  buildChatLinkKeyboard,
  handleChatLinkCallback,
  handleChatLinkCommand,
  parseChatLinkCallbackData,
} from '@/lib/bot/chatHandler';

const PROFILE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHAT_ID = -1001234567890;
const USER_ID = 555;

beforeEach(() => {
  state.rows = {};
  state.single = {};
  state.errors = {};
  state.calls = [];
  telegram.sendMessage.mockClear();
  telegram.answerCallbackQuery.mockClear();
  telegram.editMessageText.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('разбор callback_data привязки', () => {
  it('вытаскивает доску и чат', () => {
    expect(parseChatLinkCallbackData(`chat_link:${WS}:${CHAT_ID}`)).toEqual({
      workspaceId: WS,
      chatId: CHAT_ID,
    });
  });

  it('отвергает мусор', () => {
    expect(parseChatLinkCallbackData('ra:approve:1')).toBeNull();
    expect(parseChatLinkCallbackData('chat_link:')).toBeNull();
    expect(parseChatLinkCallbackData(`chat_link:${WS}:abc`)).toBeNull();
  });
});

describe('клавиатура привязки', () => {
  it('кнопка несёт workspace_id и chat_id', () => {
    const kb = buildChatLinkKeyboard([{ id: WS, slug: 'alpha', title: 'Альфа' }], CHAT_ID);
    expect(kb.inline_keyboard?.[0]?.[0]).toMatchObject({
      text: 'Альфа',
      callback_data: `chat_link:${WS}:${CHAT_ID}`,
    });
  });

  it('больше восьми досок не показываем (лимит Telegram)', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `ws-${i}`, slug: `s${i}` }));
    const kb = buildChatLinkKeyboard(many, CHAT_ID);
    expect(kb.inline_keyboard).toHaveLength(8);
    expect(kb.inline_keyboard?.length).toBe(8);
  });
});

describe('/chat — команда', () => {
  it('в личном чате отвечает, что привязка только в группах', async () => {
    await handleChatLinkCommand({
      token: 't',
      chatId: 1,
      chatType: 'private',
      userId: USER_ID,
    });
    const sent = telegram.sendMessage.mock.calls[0][1] as { text: string };
    expect(sent.text).toMatch(/групповых чатах/);
  });

  it('в группе без админских досок — внятный отказ', async () => {
    state.single.profiles = { id: PROFILE };
    state.rows.workers = [];
    await handleChatLinkCommand({
      token: 't',
      chatId: CHAT_ID,
      chatType: 'group',
      userId: USER_ID,
    });
    const sent = telegram.sendMessage.mock.calls[0][1] as { text: string };
    expect(sent.text).toMatch(/администратор/);
  });

  it('в группе показывает кнопки с досками', async () => {
    state.single.profiles = { id: PROFILE };
    state.rows.workers = [{ workspace_id: WS, workspaces: { slug: 'alpha', name: 'Альфа' } }];
    await handleChatLinkCommand({
      token: 't',
      chatId: CHAT_ID,
      chatType: 'group',
      userId: USER_ID,
    });
    const sent = telegram.sendMessage.mock.calls[0][1] as {
      text: string;
      reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(sent.text).toMatch(/К какой доске привязать/);
    expect(sent.reply_markup?.inline_keyboard[0][0].callback_data).toBe(
      `chat_link:${WS}:${CHAT_ID}`
    );
  });
});

describe('/chat — нажатие кнопки', () => {
  const callback = (overrides: Record<string, unknown> = {}) => ({
    id: 'cb1',
    data: `chat_link:${WS}:${CHAT_ID}`,
    from: { id: USER_ID },
    message: { message_id: 42, chat: { id: CHAT_ID, title: 'Группа' } },
    ...overrides,
  });

  it('не админ не может привязать чат', async () => {
    state.single.profiles = { id: PROFILE };
    state.single.workers = null; // нет строки воркера с ролью owner/admin

    await handleChatLinkCallback({ token: 't', callbackQuery: callback() as never });

    expect(state.calls.some((c) => c.op === 'upsert')).toBe(false);
    const answered = telegram.answerCallbackQuery.mock.calls[0][1] as {
      text?: string;
      show_alert?: boolean;
    };
    expect(answered.show_alert).toBe(true);
    expect(answered.text).toMatch(/администратора/);
  });

  it('админ — чат привязан, запись создана', async () => {
    state.single.profiles = { id: PROFILE };
    state.single.workers = { id: 'w1' };
    state.single.workspaces = { name: 'Альфа', slug: 'alpha' };

    await handleChatLinkCallback({ token: 't', callbackQuery: callback() as never });

    const upsert = state.calls.find((c) => c.op === 'upsert');
    expect(upsert).toBeDefined();
    expect((upsert as { row: Row }).row).toMatchObject({
      workspace_id: WS,
      chat_id: CHAT_ID,
      title: 'Группа',
      linked_by: PROFILE,
      is_active: true,
    });
    const answered = telegram.answerCallbackQuery.mock.calls[0][1] as { text?: string };
    expect(answered.text).toMatch(/привязан/);
    expect(telegram.editMessageText).toHaveBeenCalled();
  });

  it('кнопка из другого чата не привязывает этот чат', async () => {
    state.single.profiles = { id: PROFILE };
    state.single.workers = { id: 'w1' };

    await handleChatLinkCallback({
      token: 't',
      callbackQuery: callback({
        message: { message_id: 42, chat: { id: CHAT_ID + 1, title: 'Другая' } },
      }) as never,
    });

    expect(state.calls.some((c) => c.op === 'upsert')).toBe(false);
  });
});
