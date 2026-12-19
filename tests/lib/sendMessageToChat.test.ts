/**
 * sendMessageToChat (MCP-инструмент send_message_to_chat).
 *
 * Закрывает дефект D1: код проверки привязки чата читал несуществующую
 * колонку `workspace_telegram_chats.telegram_chat_id` (в таблице колонка
 * называется `chat_id`) и НЕ проверял `error` ответа. PostgREST отдавал
 * ошибку «column does not exist», но вызывающий получал `forbidden` —
 * «чат не привязан», что неотличимо от сломанного запроса.
 *
 * Тест проверяет реальные аргументы запроса (не текст исходника) — так
 * регрессия «переименуем колонку обратно» или «съедим error» будет поймана.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  sanitizeOutput: vi.fn((text: string) => text),
  logAgentEvent: vi.fn(async () => {}),
}));

import { sendMessageToChat } from '@core/domain/agent/sendMessageToChat';
import { getSupabaseClient } from '@core/shared/mcpAuth';

const WS = 'ws-11111111-1111-4111-8111-111111111111';
const CHAT_ID = 424242;

type Row = Record<string, unknown>;
type EqCall = { table: string; column: string; value: unknown };

interface Scenario {
  chatRows?: Row[];
  chatError?: { code: string; message: string } | null;
  queueError?: { message: string } | null;
}

function buildClient(scenario: Scenario) {
  const eqCalls: EqCall[] = [];
  const inserts: Array<{ table: string; row: Row }> = [];

  const chain = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    const self: Record<string, unknown> = {};

    const rows = () => (table === 'workspace_telegram_chats' ? scenario.chatRows ?? [] : []);
    const matches = () => rows().filter((row) => filters.every((f) => f(row)));

    self.select = () => self;
    self.eq = (column: string, value: unknown) => {
      eqCalls.push({ table, column, value });
      filters.push((row) => row[column] === value);
      return self;
    };
    self.maybeSingle = async () => {
      if (table === 'workspace_telegram_chats' && scenario.chatError) {
        return { data: null, error: scenario.chatError };
      }
      return { data: matches()[0] ?? null, error: null };
    };
    self.insert = (row: Row) => {
      inserts.push({ table, row });
      const inserted = { id: 'queue-1', ...row };
      return {
        select: () => ({
          single: async () =>
            scenario.queueError
              ? { data: null, error: scenario.queueError }
              : { data: inserted, error: null },
        }),
      };
    };
    self.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve({ data: matches(), error: null }).then(onFulfilled, onRejected);

    return self;
  };

  const client = {
    from: (table: string) => chain(table),
  };

  return { client, eqCalls, inserts };
}

function makeKey(overrides: Partial<{ workspaceId: string; canSendMessages: boolean }> = {}) {
  return {
    workspaceId: WS,
    canSendMessages: true,
    ...overrides,
  } as unknown as Parameters<typeof sendMessageToChat>[0]['key'];
}

describe('sendMessageToChat — проверка привязки чата', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ищет привязку по колонке chat_id, а не по telegram_chat_id', async () => {
    const { client, eqCalls } = buildClient({
      chatRows: [{ id: 'chat-1', workspace_id: WS, chat_id: CHAT_ID, is_active: true }],
    });
    (getSupabaseClient as unknown as ReturnType<typeof vi.fn>).mockReturnValue(client);

    await sendMessageToChat({
      key: makeKey(),
      agentName: 'ops_runner',
      chat_id: CHAT_ID,
      text: 'привет',
    });

    const chatFilters = eqCalls.filter((c) => c.table === 'workspace_telegram_chats');
    expect(chatFilters).toContainEqual({ table: 'workspace_telegram_chats', column: 'chat_id', value: CHAT_ID });
    expect(chatFilters).toContainEqual({ table: 'workspace_telegram_chats', column: 'workspace_id', value: WS });
    expect(
      chatFilters.some((c) => c.column === 'telegram_chat_id'),
      'в workspace_telegram_chats нет колонки telegram_chat_id — её использование ломает запрос',
    ).toBe(false);
  });

  it('ошибка БД при проверке привязки не выдаётся за «чат не привязан»', async () => {
    const { client } = buildClient({
      chatError: {
        code: 'PGRST204',
        message: "Could not find the 'telegram_chat_id' column of 'workspace_telegram_chats'",
      },
    });
    (getSupabaseClient as unknown as ReturnType<typeof vi.fn>).mockReturnValue(client);

    const err = await sendMessageToChat({
      key: makeKey(),
      agentName: 'ops_runner',
      chat_id: CHAT_ID,
      text: 'привет',
    }).catch((e) => e as Error);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Failed to verify chat binding/);
    expect((err as Error).message).not.toMatch(/does not belong to this workspace/);
  });

  it('нет привязки — forbidden', async () => {
    const { client } = buildClient({ chatRows: [] });
    (getSupabaseClient as unknown as ReturnType<typeof vi.fn>).mockReturnValue(client);

    const err = await sendMessageToChat({
      key: makeKey(),
      agentName: 'ops_runner',
      chat_id: CHAT_ID,
      text: 'привет',
    }).catch((e) => e as Error);

    expect((err as Error).message).toMatch(/does not belong to this workspace/);
  });

  it('неактивная привязка не принимается', async () => {
    const { client } = buildClient({
      chatRows: [{ id: 'chat-1', workspace_id: WS, chat_id: CHAT_ID, is_active: false }],
    });
    (getSupabaseClient as unknown as ReturnType<typeof vi.fn>).mockReturnValue(client);

    const err = await sendMessageToChat({
      key: makeKey(),
      agentName: 'ops_runner',
      chat_id: CHAT_ID,
      text: 'привет',
    }).catch((e) => e as Error);

    expect((err as Error).message).toMatch(/does not belong to this workspace/);
  });

  it('привязка есть — сообщение кладётся в очередь', async () => {
    const { client, inserts } = buildClient({
      chatRows: [{ id: 'chat-1', workspace_id: WS, chat_id: CHAT_ID, is_active: true }],
    });
    (getSupabaseClient as unknown as ReturnType<typeof vi.fn>).mockReturnValue(client);

    const result = await sendMessageToChat({
      key: makeKey(),
      agentName: 'ops_runner',
      chat_id: CHAT_ID,
      text: 'привет',
    });

    expect(result).toMatchObject({ success: true, message_id: 0 });
    const queued = inserts.find((i) => i.table === 'telegram_message_queue');
    expect(queued).toBeDefined();
    expect(queued!.row).toMatchObject({
      workspace_id: WS,
      telegram_chat_id: String(CHAT_ID),
      message: 'привет',
      source_agent: 'ops_runner',
    });
  });
});
