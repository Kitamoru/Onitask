/**
 * REST-транспорт агентской поверхности: те же лимиты, что на MCP.
 *
 * Проверяется РЕАЛЬНЫЙ handleAgentRequest: мокаются только аутентификация и
 * журнал вызовов.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const mockAssertAgentRequest = vi.hoisted(() => vi.fn());
const mockResolveAgentWorkerId = vi.hoisted(() => vi.fn());
const mockRecordToolUsage = vi.hoisted(() => vi.fn());

vi.mock('@core/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/mcpAuth')>();
  return {
    ...actual,
    assertAgentRequest: mockAssertAgentRequest,
    resolveAgentWorkerId: mockResolveAgentWorkerId,
  };
});
vi.mock('@core/shared/toolUsage', () => ({ recordToolUsage: mockRecordToolUsage }));

import { handleAgentRequest } from '@core/shared/transport';
import { DomainError } from '@core/shared/errors';

const CTX = {
  workspaceId: 'ws-1',
  agentName: 'TestAgent',
  keyAgentName: 'TestAgent',
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyOwnerWorkerId: 'w-1',
  keyOwnerRole: 'member',
};

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://onitask.example/api/agent/find_tasks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer sk-test',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAssertAgentRequest.mockResolvedValue(CTX);
  mockResolveAgentWorkerId.mockResolvedValue('w-agent');
  mockRecordToolUsage.mockResolvedValue(undefined);
});

afterEach(() => {
  delete process.env.MCP_MAX_BODY_BYTES;
});

describe('REST: Retry-After на 429', () => {
  it('лимит запросов даёт HTTP 429 с Retry-After', async () => {
    mockAssertAgentRequest.mockRejectedValue(
      new DomainError(429, 'request_rate_limit', 'Rate limit exceeded', 60)
    );

    const response = await handleAgentRequest(
      post({ query: 'x' }),
      'find_tasks',
      async () => ({ success: true })
    );

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    const payload = (await response.json()) as {
      error: { type: string };
    };
    expect(payload.error.type).toBe('request_rate_limit');
  });
});

describe('REST: лимит размера тела', () => {
  it('тело больше лимита отклоняется с 413', async () => {
    process.env.MCP_MAX_BODY_BYTES = '256';

    const response = await handleAgentRequest(
      post({ query: 'x'.repeat(1000) }),
      'find_tasks',
      async () => ({ success: true })
    );

    expect(response.status).toBe(413);
    const payload = (await response.json()) as {
      error: { type: string };
    };
    expect(payload.error.type).toBe('payload_too_large');
    expect(mockAssertAgentRequest).not.toHaveBeenCalled();
  });
});

describe('REST: обычный вызов не сломан', () => {
  it('успешный вызов возвращает 200 и результат', async () => {
    const response = await handleAgentRequest(
      post({ query: 'x' }),
      'find_tasks',
      async () => ({ success: true, tasks: [] })
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { success: boolean };
    expect(payload.success).toBe(true);
    expect(mockAssertAgentRequest).toHaveBeenCalledTimes(1);
  });
});
