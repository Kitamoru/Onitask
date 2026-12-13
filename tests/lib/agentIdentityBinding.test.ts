/**
 * INV 9 / ADR R2 — личность агента привязана к ключу.
 *
 * Проверяется РЕАЛЬНЫЙ `assertAgentRequest` (не мок): мокается только
 * `@supabase/supabase-js`, чтобы `resolveAgentKey` получил строку ключа.
 * Если проверку совпадения имён выключить, тесты «подмена личности» и
 * «личность каноническая из ключа» упадут.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type KeyRow = {
  workspace_id: string;
  agent_name: string | null;
  allowed_tools: unknown;
  can_send_messages: boolean;
  max_tasks_per_minute: number | null;
};

const keyRow: KeyRow = {
  workspace_id: 'ws-1',
  agent_name: 'Cline',
  allowed_tools: 'all',
  can_send_messages: true,
  max_tasks_per_minute: 50,
};

// Клиент БД: mcp_agent_keys отдаёт одну строку; update() — fire-and-forget.
// Счётчик общего лимита запросов (agent_tool_usage) отдаёт count: 0 —
// лимит не срабатывает и не мешает проверкам личности.
const fakeClient = {
  from: (table: string) => {
    if (table === 'agent_tool_usage') {
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              gte: async () => ({ count: 0, error: null }),
            }),
          }),
        }),
      };
    }
    return {
      select: () => ({
        eq: () => ({
          is: () => ({
            maybeSingle: async () => ({ data: { ...keyRow }, error: null }),
          }),
        }),
      }),
      update: () => ({ eq: () => ({ error: null }) }),
    };
  },
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import { assertAgentRequest } from '@core/shared/mcpAuth';
import { clearAgentKeyCache } from '@core/shared/agentKeyCache';

const RAW_KEY = 'sk_deadbeef';

beforeEach(() => {
  // Кэш проверки ключа (окно отзыва ≈ TTL) обнуляем: сценарии ниже меняют
  // строку ключа между вызовами и обязаны видеть её сразу.
  clearAgentKeyCache();
  keyRow.agent_name = 'Cline';
  keyRow.allowed_tools = 'all';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
});

describe('assertAgentRequest — привязка личности к ключу', () => {
  it('совпадающее имя принимается, личность каноническая из ключа', async () => {
    const ctx = await assertAgentRequest({
      rawKey: RAW_KEY,
      body: { agent_name: 'Cline' },
      toolName: 'update_task',
    });

    expect(ctx.agentName).toBe('Cline');
    expect(ctx.keyAgentName).toBe('Cline');
    expect(ctx.workspaceId).toBe('ws-1');
  });

  it('подмена личности отклоняется: чужое имя → 403 agent_not_allowed', async () => {
    await expect(
      assertAgentRequest({
        rawKey: RAW_KEY,
        body: { agent_name: 'Minimax' },
        toolName: 'update_task',
      }),
    ).rejects.toMatchObject({ code: 403, type: 'agent_not_allowed' });
  });

  it('имя из тела не подставляется в контекст даже при другом регистре', async () => {
    const ctx = await assertAgentRequest({
      rawKey: RAW_KEY,
      body: { agent_name: '  cline  ' },
      toolName: 'update_task',
    });

    // Регистр прощаем, но идентичность — всегда из ключа.
    expect(ctx.agentName).toBe('Cline');
  });

  it('agent_name по-прежнему обязателен (400)', async () => {
    await expect(
      assertAgentRequest({ rawKey: RAW_KEY, body: {}, toolName: 'update_task' }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });

    await expect(
      assertAgentRequest({
        rawKey: RAW_KEY,
        body: { agent_name: '   ' },
        toolName: 'update_task',
      }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });

  it('ключ без привязанной личности — fail-closed 403', async () => {
    keyRow.agent_name = null;

    await expect(
      assertAgentRequest({
        rawKey: RAW_KEY,
        body: { agent_name: 'Cline' },
        toolName: 'update_task',
      }),
    ).rejects.toMatchObject({ code: 403, type: 'agent_not_allowed' });
  });

  it('tenant isolation не сломан: чужой workspace_id → 403 forbidden', async () => {
    await expect(
      assertAgentRequest({
        rawKey: RAW_KEY,
        body: { agent_name: 'Cline', workspace_id: 'ws-other' },
        toolName: 'update_task',
      }),
    ).rejects.toMatchObject({ code: 403, type: 'forbidden' });
  });

  it('allowed_tools по-прежнему enforced', async () => {
    keyRow.allowed_tools = ['get_tasks_by_column'];

    await expect(
      assertAgentRequest({
        rawKey: RAW_KEY,
        body: { agent_name: 'Cline' },
        toolName: 'update_task',
      }),
    ).rejects.toMatchObject({ code: 403, type: 'tool_not_permitted' });
  });
});
