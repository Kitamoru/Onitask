/**
 * Аудит агентской поверхности: `logAgentEvent` и телеметрия `last_used_at`.
 *
 * Мокается ТОЛЬКО клиент БД (`@supabase/supabase-js`); проверяется РЕАЛЬНОЕ
 * поведение `lib/shared/mcpAuth.ts`.
 *
 * Что именно ловится (и почему это не «тест на текст»):
 *  - Раньше `logAgentEvent` не проверял результат insert вовсе. CHECK
 *    `agent_events_tool_check` отклонял 'update_task' / 'create_subtask' /
 *    'delete_task', вставка молча проваливалась, и аудит этих инструментов не
 *    писался ни разу. Тест с ошибкой вставки падает на старом коде.
 *  - Раньше `last_used_at` обновлялся fire-and-forget (`void ...`) и в проде не
 *    долетал: у всех ключей стоял NULL. Тест с отложенным ответом БД падает на
 *    старом коде — флаг не успевает выставиться к моменту возврата из
 *    `resolveAgentKey`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const keyRow = {
  workspace_id: 'ws-1',
  agent_name: 'Cline',
  allowed_tools: 'all',
  can_send_messages: true,
  max_tasks_per_minute: 50,
};

const state = {
  insertError: null as { message: string } | null,
  insertThrows: false,
  updateError: null as { message: string } | null,
  lastUsedAtUpdated: false,
};

const fakeClient = {
  from: (table: string) => {
    if (table === 'agent_events') {
      return {
        insert: async () => {
          if (state.insertThrows) throw new Error('network down');
          return { error: state.insertError };
        },
      };
    }
    if (table === 'mcp_agent_keys') {
      return {
        select: () => ({
          eq: () => ({
            is: () => ({
              maybeSingle: async () => ({ data: { ...keyRow }, error: null }),
            }),
          }),
        }),
        // Ответ приходит с задержкой: fire-and-forget к моменту возврата из
        // resolveAgentKey не успевает завершиться.
        update: () => ({
          eq: () =>
            new Promise((resolve) =>
              setTimeout(() => {
                state.lastUsedAtUpdated = true;
                resolve({ error: state.updateError });
              }, 20)
            ),
        }),
      };
    }
    throw new Error(`unexpected table: ${table}`);
  },
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import { logAgentEvent, resolveAgentKey } from '@core/shared/mcpAuth';
import { clearAgentKeyCache } from '@core/shared/agentKeyCache';

const RAW_KEY = 'sk_deadbeef';

function makeErrorSpy() {
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

let errorSpy: ReturnType<typeof makeErrorSpy>;

beforeEach(() => {
  // Кэш проверки ключа обнуляем: тест ниже считает обновление last_used_at.
  clearAgentKeyCache();
  state.insertError = null;
  state.insertThrows = false;
  state.updateError = null;
  state.lastUsedAtUpdated = false;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
  errorSpy = makeErrorSpy();
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe('logAgentEvent — потеря аудита не проходит молча', () => {
  it('ошибка вставки логируется с именем инструмента и не роняет мутацию', async () => {
    state.insertError = { message: 'new row violates check constraint' };

    await expect(
      logAgentEvent('ws-1', 'Cline', 'delete_task', null, 'summary', null, null)
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const message = String(errorSpy.mock.calls[0][0]);
    expect(message).toContain('agent_events insert failed');
    expect(message).toContain('delete_task');
    expect(message).toContain('Cline');
  });

  it('успешная вставка не пишет в лог ошибок', async () => {
    await logAgentEvent('ws-1', 'Cline', 'create_task', null, null, null, null);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('брошенное исключение тоже логируется с именем инструмента', async () => {
    state.insertThrows = true;

    await expect(
      logAgentEvent('ws-1', 'Cline', 'create_subtask', null, null, null, null)
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('create_subtask');
  });
});

describe('resolveAgentKey — телеметрия использования ключа', () => {
  it('дожидается обновления last_used_at', async () => {
    const ctx = await resolveAgentKey(RAW_KEY);

    expect(ctx.workspaceId).toBe('ws-1');
    // На fire-and-forget коде здесь было бы false.
    expect(state.lastUsedAtUpdated).toBe(true);
  });

  it('ошибка обновления last_used_at не роняет аутентификацию', async () => {
    state.updateError = { message: 'permission denied' };

    const ctx = await resolveAgentKey(RAW_KEY);

    expect(ctx.keyAgentName).toBe('Cline');
  });
});
