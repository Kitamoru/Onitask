/**
 * Журнал вызовов инструментов: `recordToolUsage` (таблица agent_tool_usage).
 *
 * Мокается ТОЛЬКО клиент БД (`@supabase/supabase-js`); проверяется РЕАЛЬНОЕ
 * поведение `lib/shared/toolUsage.ts`.
 *
 * Что ловится:
 *  - строка уходит со всеми полями (workspace/agent/tool/transport) — без
 *    transport журнал не отличает MCP от REST, ради чего он и заводился;
 *  - ошибка вставки не проходит молча (тот же класс дефекта, что был с
 *    `logAgentEvent`: результат insert не проверялся — аудит «терялся» тихо);
 *  - время вызова пишется в duration_ms (миграция 170), без измерения — null;
 *  - вставка ДОЖИДАЕТСЯ ответа БД: fire-and-forget уже однажды «не долетал»
 *    с `last_used_at`, и журнал оставался пустым без единой ошибки.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = {
  inserts: [] as Record<string, unknown>[],
  insertError: null as { message: string } | null,
  insertThrows: false,
  insertCompleted: false,
  delayMs: 0,
};

const fakeClient = {
  from: (table: string) => {
    if (table !== 'agent_tool_usage') {
      throw new Error(`unexpected table: ${table}`);
    }
    return {
      insert: (payload: Record<string, unknown>) => {
        state.inserts.push(payload);
        if (state.insertThrows) throw new Error('network down');
        return new Promise((resolve) =>
          setTimeout(() => {
            state.insertCompleted = true;
            resolve({ error: state.insertError });
          }, state.delayMs),
        );
      },
    };
  },
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import { recordToolUsage } from '@core/shared/toolUsage';

function makeErrorSpy() {
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

let errorSpy: ReturnType<typeof makeErrorSpy>;

beforeEach(() => {
  state.inserts = [];
  state.insertError = null;
  state.insertThrows = false;
  state.insertCompleted = false;
  state.delayMs = 0;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe('recordToolUsage', () => {
  it('пишет одну строку со всеми полями', async () => {
    await recordToolUsage({
      workspaceId: 'ws-1',
      agentName: 'Cline',
      tool: 'get_tasks_by_column',
      transport: 'mcp',
    });

    expect(state.inserts).toEqual([
      {
        workspace_id: 'ws-1',
        agent_name: 'Cline',
        tool: 'get_tasks_by_column',
        transport: 'mcp',
        duration_ms: null,
      },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('пишет время вызова, если оно измерено (миграция 170)', async () => {
    await recordToolUsage({
      workspaceId: 'ws-1',
      agentName: 'Cline',
      tool: 'get_tasks_by_column',
      transport: 'mcp',
      duration_ms: 42,
    });

    expect(state.inserts[0]).toMatchObject({ duration_ms: 42 });
  });

  it('read-only инструмент тоже попадает в журнал (в agent_events его нет)', async () => {
    await recordToolUsage({
      workspaceId: 'ws-1',
      agentName: 'Cline',
      tool: 'get_task_context',
      transport: 'rest',
    });

    expect(state.inserts[0]).toMatchObject({
      tool: 'get_task_context',
      transport: 'rest',
    });
  });

  it('дожидается ответа БД, а не fire-and-forget', async () => {
    state.delayMs = 20;

    await recordToolUsage({
      workspaceId: 'ws-1',
      agentName: 'Cline',
      tool: 'create_task',
      transport: 'mcp',
    });

    // На fire-and-forget здесь было бы false.
    expect(state.insertCompleted).toBe(true);
  });

  it('ошибка вставки логируется и не роняет вызов инструмента', async () => {
    state.insertError = { message: 'permission denied' };

    await expect(
      recordToolUsage({
        workspaceId: 'ws-1',
        agentName: 'Cline',
        tool: 'create_task',
        transport: 'mcp',
      }),
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const message = String(errorSpy.mock.calls[0][0]);
    expect(message).toContain('toolUsage] insert failed');
    expect(message).toContain('create_task');
    expect(message).toContain('mcp');
  });

  it('брошенное исключение тоже логируется', async () => {
    state.insertThrows = true;

    await expect(
      recordToolUsage({
        workspaceId: 'ws-1',
        agentName: 'Cline',
        tool: 'move_task',
        transport: 'rest',
      }),
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('toolUsage] insert threw');
  });
});
