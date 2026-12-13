/**
 * Кэш проверки MCP-ключа (lib/shared/agentKeyCache.ts).
 *
 * Проверяется ПОВЕДЕНИЕМ: мокается только клиент БД, реально работает
 * resolveAgentKey с кэшем. Ключевые свойства:
 *
 *   · попадание в кэш не ходит в БД (и не пишет last_used_at на каждый вызов);
 *   · ОКНО ОТЗЫВА: отзыв ключа замечается не сразу, а в пределах TTL;
 *   · СРОК ДЕЙСТВИЯ (expires_at) проверяется ВСЕГДА, даже из кэша: кэш не
 *     продлевает жизнь ключа.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const keyRow = {
  workspace_id: 'ws-1',
  agent_name: 'Cline',
  allowed_tools: 'all',
  can_send_messages: true,
  max_tasks_per_minute: 50,
  created_by: null as string | null,
  expires_at: null as string | null,
  revoked_at: null as string | null,
};

const state = {
  selects: 0,
  updates: 0,
  revoked: false,
};

const fakeClient = {
  from: (table: string) => {
    if (table === 'mcp_agent_keys') {
      return {
        select: () => ({
          eq: () => ({
            is: () => ({
              maybeSingle: async () => {
                state.selects += 1;
                return {
                  data: state.revoked ? null : { ...keyRow },
                  error: null,
                };
              },
            }),
          }),
        }),
        update: () => ({
          eq: () => {
            state.updates += 1;
            return Promise.resolve({ error: null });
          },
        }),
      };
    }
    if (table === 'workers') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    throw new Error(`unexpected table: ${table}`);
  },
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import { resolveAgentKey } from '@core/shared/mcpAuth';
import { clearAgentKeyCache } from '@core/shared/agentKeyCache';

const RAW_KEY = 'sk_deadbeef';

beforeEach(() => {
  keyRow.expires_at = null;
  keyRow.revoked_at = null;
  state.selects = 0;
  state.updates = 0;
  state.revoked = false;
  clearAgentKeyCache();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
});

describe('кэш проверки ключа', () => {
  it('первый вызов идёт в БД и обновляет last_used_at', async () => {
    const ctx = await resolveAgentKey(RAW_KEY);

    expect(ctx.workspaceId).toBe('ws-1');
    expect(state.selects).toBe(1);
    expect(state.updates).toBe(1);
  });

  it('второй вызов обслуживается из кэша: ни SELECT, ни UPDATE в БД', async () => {
    await resolveAgentKey(RAW_KEY);
    const after = { ...state };

    const ctx = await resolveAgentKey(RAW_KEY);

    expect(ctx.workspaceId).toBe('ws-1');
    expect(state.selects).toBe(after.selects);
    expect(state.updates).toBe(after.updates);
  });

  it('ОКНО ОТЗЫВА: отозванный ключ ещё работает в пределах TTL кэша', async () => {
    await resolveAgentKey(RAW_KEY);
    state.revoked = true;

    // Кэш жив: отзыв пока не замечен — это и есть цена кэша.
    const ctx = await resolveAgentKey(RAW_KEY);
    expect(ctx.workspaceId).toBe('ws-1');
    expect(state.selects).toBe(1);
  });

  it('после истечения TTL кэш пуст: отзыв замечается', async () => {
    vi.useFakeTimers();
    try {
      await resolveAgentKey(RAW_KEY);
      state.revoked = true;

      vi.advanceTimersByTime(60_000);

      await expect(resolveAgentKey(RAW_KEY)).rejects.toMatchObject({
        code: 401,
        type: 'unauthorized',
      });
      expect(state.selects).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('СРОК ДЕЙСТВИЯ проверяется даже из кэша: истёкший ключ не работает', async () => {
    vi.useFakeTimers();
    try {
      // Ключ истекает через 100 мс, а TTL кэша — 45 с: второй вызов будет
      // Попаданием в кэш, и срок должен быть проверен именно там.
      keyRow.expires_at = new Date(Date.now() + 100).toISOString();
      await resolveAgentKey(RAW_KEY);

      vi.advanceTimersByTime(200);

      await expect(resolveAgentKey(RAW_KEY)).rejects.toMatchObject({
        code: 401,
        type: 'unauthorized',
      });
      // Отказ пришёл из кэша, а не из повторного чтения БД.
      expect(state.selects).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
