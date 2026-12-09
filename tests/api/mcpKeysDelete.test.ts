/**
 * DELETE /api/mcp-keys/[keyHash] — жёсткое удаление ключа.
 *
 * Регрессия: роут делал soft revoke (`UPDATE ... SET revoked_at = now()`),
 * строка оставалась в `mcp_agent_keys` и копилась там невидимой (GET отдаёт
 * только `revoked_at IS NULL`), хотя UI обещает «Удалить ключ».
 *
 * Зовётся РЕАЛЬНЫЙ обработчик; мокаются только транспорт (supabase-клиент) и
 * валидация initData. Откат к soft revoke уронит тест «строка удаляется»:
 * он проверяет, что по таблице ключей ушёл DELETE, а не UPDATE с revoked_at.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('../../lib/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('../../src/lib/telegram/validate', () => ({ validateTelegramInitData: vi.fn() }));

import { DELETE } from '@/app/api/mcp-keys/[keyHash]/route';
import { createServerClient } from '../../lib/supabase';
import { validateTelegramInitData } from '../../src/lib/telegram/validate';

const KEY_HASH = 'hash-1';
const WS = 'ws-1';

interface DbResult {
  data: unknown;
  error: unknown;
}

interface DbOptions {
  profile?: { id: string } | null;
  workspaces?: Array<{ workspace_id: string }>;
  /** Очередь ответов на DELETE mcp_agent_keys (по одному на вызов). */
  deleteResults?: DbResult[];
  deactivateError?: { message: string } | null;
}

function makeDb(opts: DbOptions = {}) {
  const log = {
    tables: [] as string[],
    keyCalls: [] as Array<{
      op: string;
      eq: Record<string, unknown>;
      in: Record<string, unknown>;
      is: Record<string, unknown>;
    }>,
    workerUpdates: [] as Array<{
      payload: Record<string, unknown>;
      eq: Record<string, unknown>;
    }>,
  };

  const deleteResults = opts.deleteResults ?? [
    {
      data: [{ id: 'key-1', agent_name: 'Cline', workspace_id: WS }],
      error: null,
    },
  ];

  const from = (table: string) => {
    log.tables.push(table);
    const eq: Record<string, unknown> = {};
    const inFilters: Record<string, unknown> = {};
    const isFilters: Record<string, unknown> = {};
    let op = 'select';
    let payload: Record<string, unknown> = {};

    const resolve = (): DbResult => {
      if (table === 'mcp_agent_keys') {
        log.keyCalls.push({
          op,
          eq: { ...eq },
          in: { ...inFilters },
          is: { ...isFilters },
        });
        if (op === 'delete') {
          return deleteResults.shift() ?? { data: [], error: null };
        }
        return { data: null, error: null };
      }
      if (table === 'workers') {
        if (op === 'update') {
          log.workerUpdates.push({ payload: { ...payload }, eq: { ...eq } });
          return { data: null, error: opts.deactivateError ?? null };
        }
        return { data: opts.workspaces ?? [{ workspace_id: WS }], error: null };
      }
      if (table === 'profiles') {
        return {
          data: opts.profile === undefined ? { id: 'profile-1' } : opts.profile,
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.delete = () => {
      op = 'delete';
      return chain;
    };
    chain.update = (values: Record<string, unknown>) => {
      op = 'update';
      payload = values;
      return chain;
    };
    chain.eq = (column: string, value: unknown) => {
      eq[column] = value;
      return chain;
    };
    chain.in = (column: string, values: unknown) => {
      inFilters[column] = values;
      return chain;
    };
    chain.is = (column: string, value: unknown) => {
      isFilters[column] = value;
      return chain;
    };
    chain.maybeSingle = () => Promise.resolve(resolve());
    // PostgREST-билдер thenable — роут ждёт запрос без .single()
    chain.then = (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onOk, onErr);

    return chain;
  };

  return { from, log };
}

function makeRequest(initData: string | null): NextRequest {
  const url = new URL(`http://localhost/api/mcp-keys/${KEY_HASH}`);
  if (initData !== null) url.searchParams.set('init_data', initData);
  return { url: url.toString() } as unknown as NextRequest;
}

function callDelete(initData: string | null = 'init-data') {
  return DELETE(makeRequest(initData), {
    params: Promise.resolve({ keyHash: KEY_HASH }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TELEGRAM_BOT_TOKEN = 'bot-token';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(validateTelegramInitData).mockReturnValue({
    valid: true,
    user: { id: '123', first_name: 'Owner', language_code: 'ru' },
  });
});

describe('DELETE /api/mcp-keys/[keyHash] — жёсткое удаление', () => {
  it('строка ключа удаляется физически, а не помечается revoked_at', async () => {
    const db = makeDb();
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();
    const body = (await res.json()) as { success: boolean };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    // Ровно один запрос к таблице ключей и это DELETE.
    expect(db.log.keyCalls).toHaveLength(1);
    expect(db.log.keyCalls[0].op).toBe('delete');
  });

  it('запрос ограничен ключом и досками пользователя', async () => {
    const db = makeDb();
    vi.mocked(createServerClient).mockReturnValue(db as never);

    await callDelete();

    expect(db.log.keyCalls[0].eq).toMatchObject({ key_hash: KEY_HASH });
    expect(db.log.keyCalls[0].in).toMatchObject({ workspace_id: [WS] });
  });

  it('агент-worker деактивируется', async () => {
    const db = makeDb();
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();

    expect(res.status).toBe(200);
    expect(db.log.workerUpdates).toEqual([
      {
        payload: { is_active: false },
        eq: {
          workspace_id: WS,
          type: 'agent',
          source_id: 'agent::Cline',
          is_active: true,
        },
      },
    ]);
  });

  it('ключ чужой доски → 404, агент не деактивируется', async () => {
    const db = makeDb({ deleteResults: [{ data: [], error: null }] });
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();

    expect(res.status).toBe(404);
    expect(db.log.workerUpdates).toEqual([]);
  });

  it('повторное удаление → 404, без повторной деактивации агента', async () => {
    const db = makeDb({
      deleteResults: [
        { data: [{ id: 'key-1', agent_name: 'Cline', workspace_id: WS }], error: null },
        { data: [], error: null },
      ],
    });
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const first = await callDelete();
    const second = await callDelete();

    expect(first.status).toBe(200);
    expect(second.status).toBe(404);
    expect(db.log.workerUpdates).toHaveLength(1);
  });

  it('ошибка БД → 500 и агент не деактивируется', async () => {
    const db = makeDb({
      deleteResults: [{ data: null, error: { message: 'permission denied' } }],
    });
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();

    expect(res.status).toBe(500);
    expect(db.log.workerUpdates).toEqual([]);
  });

  it('ошибка деактивации агента не роняет уже выполненное удаление', async () => {
    const db = makeDb({ deactivateError: { message: 'permission denied' } });
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();
    const body = (await res.json()) as { success: boolean };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });
});

describe('DELETE /api/mcp-keys/[keyHash] — авторизация', () => {
  it('без init_data → 400, в БД не ходим', async () => {
    const db = makeDb();
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete(null);

    expect(res.status).toBe(400);
    expect(db.log.tables).toEqual([]);
  });

  it('невалидный init_data → 401, в БД не ходим', async () => {
    const db = makeDb();
    vi.mocked(createServerClient).mockReturnValue(db as never);
    vi.mocked(validateTelegramInitData).mockReturnValue({
      valid: false,
      error: 'invalid_hash',
    });

    const res = await callDelete();

    expect(res.status).toBe(401);
    expect(db.log.tables).toEqual([]);
  });

  it('профиль не найден → 404, ключи не трогаем', async () => {
    const db = makeDb({ profile: null });
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();

    expect(res.status).toBe(404);
    expect(db.log.keyCalls).toEqual([]);
  });

  it('нет ни одной доски → 404, DELETE не отправляется', async () => {
    const db = makeDb({ workspaces: [] });
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await callDelete();

    expect(res.status).toBe(404);
    expect(db.log.keyCalls).toEqual([]);
  });
});
