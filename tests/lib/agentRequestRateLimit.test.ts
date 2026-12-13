/**
 * Общий лимит запросов агента (contract §10).
 *
 * Счётчик живёт в Postgres (строки журнала agent_tool_usage за минуту), но
 * проверяем мы РЕАЛЬНУЮ функцию: мокается только клиент БД. Если проверку
 * отключить, тесты на 429 упадут.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  count: 0,
  error: null as { message: string } | null,
}));

const fakeClient = vi.hoisted(() => ({
  from: (table: string) => {
    if (table !== 'agent_tool_usage') {
      throw new Error('unexpected table: ' + table);
    }
    return {
      select: () => ({
        eq: () => ({
          eq: () => ({
            gte: async () => ({ count: state.count, error: state.error }),
          }),
        }),
      }),
    };
  },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import {
  checkAgentRequestRateLimit,
  maxAgentRequestsPerMinute,
  DEFAULT_MAX_REQUESTS_PER_MINUTE,
} from '@core/shared/mcpAuth';

beforeEach(() => {
  state.count = 0;
  state.error = null;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
  delete process.env.MCP_MAX_REQUESTS_PER_MINUTE;
});

describe('checkAgentRequestRateLimit', () => {
  it('ниже лимита запрос проходит', async () => {
    state.count = 10;

    await expect(
      checkAgentRequestRateLimit('ws-1', 'Agent', 240)
    ).resolves.toBeUndefined();
  });

  it('на лимите запрос отклоняется с 429 и Retry-After', async () => {
    state.count = 240;

    await expect(
      checkAgentRequestRateLimit('ws-1', 'Agent', 240)
    ).rejects.toMatchObject({
      code: 429,
      type: 'request_rate_limit',
      retryAfterSeconds: 60,
    });
  });

  it('ошибка счётчика не роняет вызов (fail-open)', async () => {
    state.error = { message: 'db down' };

    await expect(
      checkAgentRequestRateLimit('ws-1', 'Agent', 240)
    ).resolves.toBeUndefined();
  });
});

describe('maxAgentRequestsPerMinute', () => {
  it('по умолчанию — дефолт из модуля', () => {
    expect(maxAgentRequestsPerMinute()).toBe(DEFAULT_MAX_REQUESTS_PER_MINUTE);
  });

  it('переопределяется переменной окружения', () => {
    process.env.MCP_MAX_REQUESTS_PER_MINUTE = '30';

    expect(maxAgentRequestsPerMinute()).toBe(30);
  });

  it('некорректное значение игнорируется', () => {
    process.env.MCP_MAX_REQUESTS_PER_MINUTE = 'не число';

    expect(maxAgentRequestsPerMinute()).toBe(DEFAULT_MAX_REQUESTS_PER_MINUTE);
  });
});
