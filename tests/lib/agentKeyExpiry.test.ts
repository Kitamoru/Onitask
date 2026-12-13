/**
 * Срок жизни MCP-ключа: `expires_at` (миграция 043) обязан проверяться в
 * `resolveAgentKey`.
 *
 * Регрессия: колонка читалась только UI («Действует до …»), а аутентификация
 * её игнорировала — истёкший ключ продолжал работать бесконечно.
 *
 * Мокается ТОЛЬКО клиент БД (`@supabase/supabase-js`); проверяется РЕАЛЬНОЕ
 * поведение `lib/shared/mcpAuth.ts`. Если проверку выключить, тест «истёкший
 * ключ отклоняется» упадёт.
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
};

const state = { lastUsedAtUpdated: false };

const fakeClient = {
  from: (table: string) => {
    if (table === 'mcp_agent_keys') {
      return {
        select: () => ({
          eq: () => ({
            is: () => ({
              maybeSingle: async () => ({ data: { ...keyRow }, error: null }),
            }),
          }),
        }),
        update: () => ({
          eq: () => {
            state.lastUsedAtUpdated = true;
            return Promise.resolve({ error: null });
          },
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
  // Кэш проверки ключа обнуляем: каждый сценарий — со своим сроком действия.
  clearAgentKeyCache();
  keyRow.expires_at = null;
  state.lastUsedAtUpdated = false;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
});

describe('resolveAgentKey — срок жизни ключа', () => {
  it('истёкший ключ отклоняется с 401 и телеметрия не пишется', async () => {
    keyRow.expires_at = new Date(Date.now() - 60_000).toISOString();

    await expect(resolveAgentKey(RAW_KEY)).rejects.toMatchObject({
      code: 401,
      type: 'unauthorized',
    });
    expect(state.lastUsedAtUpdated).toBe(false);
  });

  it('действующий ключ проходит', async () => {
    keyRow.expires_at = new Date(Date.now() + 60_000).toISOString();

    const ctx = await resolveAgentKey(RAW_KEY);

    expect(ctx.workspaceId).toBe('ws-1');
    expect(state.lastUsedAtUpdated).toBe(true);
  });

  it('бессрочный ключ (expires_at = NULL) проходит', async () => {
    keyRow.expires_at = null;

    const ctx = await resolveAgentKey(RAW_KEY);

    expect(ctx.keyAgentName).toBe('Cline');
  });
});
