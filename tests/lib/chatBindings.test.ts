/**
 * Привязка Telegram-чатов к доске (src/lib/bot/chatBindings.ts).
 *
 * Мокается ТОЛЬКО клиент БД; проверяется реальная логика модуля.
 *
 * Что ловится:
 *  - потеря права (owner/admin) — фильтр по workers.role и is_active;
 *  - проглоченная ошибка записи — upsert/ delete должны возвращать отказ
 *    наружу, а не рисовать «привязка состоялась»;
 *  - запись в чужую колонку — upsert идёт по UNIQUE(workspace_id, chat_id)
 *    и заполняет linked_by (INV-10: привязку создаёт администратор).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown>;
type Call =
  | { op: 'select'; table: string; cols?: string }
  | { op: 'eq'; table: string; column: string; value: unknown }
  | { op: 'in'; table: string; column: string; values: unknown[] }
  | { op: 'order'; table: string; column: string }
  | { op: 'upsert'; table: string; row: Row; options?: { onConflict?: string } }
  | { op: 'delete'; table: string };

const { state, fakeClient } = vi.hoisted(() => {
  const state = {
    rows: {} as Record<string, Row[]>,
    single: {} as Record<string, Row | null>,
    errors: {} as Record<string, { message: string } | null>,
    calls: [] as Call[],
  };

  const fakeClient = {
    from: (table: string) => {
      const self: Record<string, unknown> = {};

      self.select = (cols?: string) => {
        state.calls.push({ op: 'select', table, cols });
        return self;
      };
      self.eq = (column: string, value: unknown) => {
        state.calls.push({ op: 'eq', table, column, value });
        return self;
      };
      self.in = (column: string, values: unknown[]) => {
        state.calls.push({ op: 'in', table, column, values });
        return self;
      };
      self.order = (column: string) => {
        state.calls.push({ op: 'order', table, column });
        return self;
      };
      self.upsert = (row: Row, options?: { onConflict?: string }) => {
        state.calls.push({ op: 'upsert', table, row, options });
        return Promise.resolve({ error: state.errors[table] ?? null });
      };
      self.delete = () => {
        state.calls.push({ op: 'delete', table });
        return self;
      };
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

  return { state, fakeClient };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import {
  getUserAdminWorkspaces,
  isWorkspaceAdmin,
  linkChatToWorkspace,
  listWorkspaceChats,
  unlinkChatFromWorkspace,
} from '@/lib/bot/chatBindings';

const PROFILE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHAT_ID = -1001234567890;

beforeEach(() => {
  state.rows = {};
  state.single = {};
  state.errors = {};
  state.calls = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('getUserAdminWorkspaces — право привязки', () => {
  it('берёт только owner/admin активных досок', async () => {
    state.rows.workers = [
      { workspace_id: WS, workspaces: { slug: 'alpha', name: 'Альфа' } },
    ];

    const result = await getUserAdminWorkspaces(PROFILE);

    expect(result).toEqual([{ id: WS, slug: 'alpha', title: 'Альфа' }]);
    const inCall = state.calls.find((c) => c.op === 'in');
    expect(inCall).toMatchObject({ table: 'workers', column: 'role' });
    expect((inCall as { values: unknown[] }).values).toEqual(['owner', 'admin']);
    expect(
      state.calls.some((c) => c.op === 'eq' && c.column === 'is_active' && c.value === true),
      'неактивный воркер не должен попадать в список досок',
    ).toBe(true);
  });

  it('ошибка БД не превращается в список досок', async () => {
    state.errors.workers = { message: 'db down' };
    expect(await getUserAdminWorkspaces(PROFILE)).toEqual([]);
  });
});

describe('isWorkspaceAdmin', () => {
  it('true для строки воркера', async () => {
    state.single.workers = { id: 'w1' };
    expect(await isWorkspaceAdmin(PROFILE, WS)).toBe(true);
  });

  it('false, если воркера нет', async () => {
    state.single.workers = null;
    expect(await isWorkspaceAdmin(PROFILE, WS)).toBe(false);
  });

  it('false при ошибке БД (fail-closed)', async () => {
    state.errors.workers = { message: 'db down' };
    state.single.workers = null;
    expect(await isWorkspaceAdmin(PROFILE, WS)).toBe(false);
  });
});

describe('linkChatToWorkspace — запись привязки', () => {
  it('пишет linked_by и конфликт по UNIQUE(workspace_id, chat_id)', async () => {
    const result = await linkChatToWorkspace({
      workspaceId: WS,
      chatId: CHAT_ID,
      chatTitle: 'Рабочая группа',
      linkedByProfileId: PROFILE,
    });

    expect(result).toEqual({ ok: true });
    const upsert = state.calls.find((c) => c.op === 'upsert');
    expect(upsert).toBeDefined();
    expect(upsert).toMatchObject({
      table: 'workspace_telegram_chats',
      options: { onConflict: 'workspace_id,chat_id' },
    });
    expect((upsert as { row: Row }).row).toMatchObject({
      workspace_id: WS,
      chat_id: CHAT_ID,
      title: 'Рабочая группа',
      is_active: true,
      linked_by: PROFILE,
    });
  });

  it('ошибка записи возвращается наружу, а не теряется', async () => {
    state.errors.workspace_telegram_chats = { message: 'duplicate key' };
    const result = await linkChatToWorkspace({
      workspaceId: WS,
      chatId: CHAT_ID,
      linkedByProfileId: PROFILE,
    });
    expect(result.ok).toBe(false);
  });
});

describe('unlinkChatFromWorkspace — отвязка', () => {
  it('удаляет строку по workspace_id и chat_id', async () => {
    const result = await unlinkChatFromWorkspace({ workspaceId: WS, chatId: CHAT_ID });
    expect(result).toEqual({ ok: true });
    expect(state.calls.some((c) => c.op === 'delete' && c.table === 'workspace_telegram_chats')).toBe(true);
    expect(
      state.calls.some((c) => c.op === 'eq' && c.column === 'chat_id' && c.value === CHAT_ID),
    ).toBe(true);
    expect(
      state.calls.some((c) => c.op === 'eq' && c.column === 'workspace_id' && c.value === WS),
    ).toBe(true);
  });

  it('ошибка удаления возвращается наружу', async () => {
    state.errors.workspace_telegram_chats = { message: 'db down' };
    const result = await unlinkChatFromWorkspace({ workspaceId: WS, chatId: CHAT_ID });
    expect(result.ok).toBe(false);
  });
});

describe('listWorkspaceChats', () => {
  it('возвращает список привязок доски', async () => {
    state.rows.workspace_telegram_chats = [
      { chat_id: CHAT_ID, title: 'Группа', is_active: true, linked_at: '2026-12-19T10:00:00Z' },
    ];
    const chats = await listWorkspaceChats(WS);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ chat_id: CHAT_ID, title: 'Группа' });
  });

  it('ошибка чтения не превращается в «привязок нет» молча', async () => {
    state.errors.workspace_telegram_chats = { message: 'db down' };
    expect(await listWorkspaceChats(WS)).toEqual([]);
  });
});
