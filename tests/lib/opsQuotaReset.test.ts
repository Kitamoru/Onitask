/**
 * ops-путь: исчерпанная квота (ONIT-102).
 *
 * opsQuota — реальный код поверх мокнутого клиента БД. Проверяется то, что агент
 * получает при отказе: 429 с временем сброса из ответа RPC, а не «ждите
 * сброса» без даты. Сбой RPC по-прежнему fail-closed (503).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const WS = 'ws-1';
let rpcResponse: { data: unknown; error: unknown } = { data: null, error: null };

vi.mock('@core/shared/mcpAuth', () => ({
  bearerFromHeaders: vi.fn(),
  resolveAgentKey: vi.fn(),
  getSupabaseClient: vi.fn(() => ({
    rpc: async () => rpcResponse,
  })),
}));

import { opsQuota } from '@core/shared/opsTransport';

beforeEach(() => {
  rpcResponse = { data: null, error: null };
});

describe('opsQuota — отказ по квоте', () => {
  it('429 называет время сброса из ответа RPC', async () => {
    rpcResponse = {
      data: {
        success: false,
        kind: 'work',
        used: 300,
        max: 300,
        remaining: 0,
        resets_at: '2026-12-11T00:00:00+00:00',
      },
      error: null,
    };

    await expect(opsQuota(WS, 'agent-1')).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
    });
    await expect(opsQuota(WS, 'agent-1')).rejects.toThrow(
      /2026-12-11T00:00:00\+00:00/,
    );
  });

  it('сбой RPC — 503, мутация не проходит молча', async () => {
    rpcResponse = { data: null, error: { message: 'boom' } };

    await expect(opsQuota(WS, 'agent-1')).rejects.toMatchObject({
      status: 503,
      code: 'quota_unavailable',
    });
  });

  it('успешный ответ — без исключения', async () => {
    rpcResponse = {
      data: { success: true, remaining: 10, resets_at: '2026-12-11T00:00:00+00:00' },
      error: null,
    };

    await expect(opsQuota(WS, 'agent-1')).resolves.toBeUndefined();
  });
});
