/**
 * Транспортные лимиты MCP (пакет «5 пунктов»):
 *   1. Компактный JSON вместо дублирующего pretty-print.
 *   2. Согласование MCP-Protocol-Version + 400 на неподдерживаемую версию.
 *   3. HTTP 429 + заголовок Retry-After.
 *   4. HTTP 413 на тело больше лимита.
 *   5. Валидация аргументов по объявленной inputSchema ДО домена.
 *
 * Проверяем поведением, а не текстом: домен замокан, и мы убеждаемся, что он
 * НЕ вызван там, где следовало отклонить запрос, и вызван там, где следовало
 * пропустить. Если отключить какую-либо из проверок, тесты упадут.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const mockAssertAgentRequest = vi.hoisted(() => vi.fn());
const mockResolveAgentWorkerId = vi.hoisted(() => vi.fn());
const mockRecordToolUsage = vi.hoisted(() => vi.fn());
const mockGetAgentStatus = vi.hoisted(() => vi.fn());
const mockCreateTask = vi.hoisted(() => vi.fn());

vi.mock('@core/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/mcpAuth')>();
  return {
    ...actual,
    assertAgentRequest: mockAssertAgentRequest,
    resolveAgentWorkerId: mockResolveAgentWorkerId,
  };
});
vi.mock('@core/shared/toolUsage', () => ({ recordToolUsage: mockRecordToolUsage }));
// Идемпотентность живёт в Postgres — для этого файла она не нужна: нас
// интересует только то, что аргументы дошли до домена.
vi.mock('@core/shared/idempotency', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/idempotency')>();
  return {
    ...actual,
    runIdempotentTool: async (opts: {
      run: () => Promise<unknown>;
    }) => ({ result: await opts.run(), replayed: false }),
  };
});
vi.mock('@core/domain/agent/getAgentStatus', () => ({ getAgentStatus: mockGetAgentStatus }));
vi.mock('@core/domain/agent/createTask', () => ({ createTask: mockCreateTask }));

import { POST } from '@/app/api/mcp/route';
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

function rpc(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://onitask.example/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function callTool(
  name: string,
  args: Record<string, unknown> = {},
  id = 1,
  headers: Record<string, string> = {}
) {
  return rpc(
    { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    headers
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAssertAgentRequest.mockResolvedValue(CTX);
  mockResolveAgentWorkerId.mockResolvedValue('w-agent');
  mockRecordToolUsage.mockResolvedValue(undefined);
  mockGetAgentStatus.mockResolvedValue({ success: true });
  mockCreateTask.mockResolvedValue({ success: true, task: { full_id: 'ALP-1' } });
});

afterEach(() => {
  delete process.env.MCP_MAX_BODY_BYTES;
});

describe('MCP: формат результата tools/call без дублирования payload', () => {
  const result = {
    success: true,
    agent_name: 'TestAgent',
    quota: { work: { used: 1, max: 100, remaining: 99 } },
  };

  it('для 2025-03-26 отдаёт только compact-JSON в content, без structuredContent', async () => {
    mockGetAgentStatus.mockResolvedValue(result);

    const response = await POST(callTool('get_agent_status'));
    const payload = (await response.json()) as {
      result: { content: Array<{ text: string }>; structuredContent?: unknown };
    };

    const text = payload.result.content[0].text;
    expect(text).toBe(JSON.stringify(result));
    expect(text).not.toContain('\n');
    // pretty-print ровно в этом же месте раздувал ответ на четверть.
    expect(text.length).toBeLessThan(JSON.stringify(result, null, 2).length);
    expect(payload.result.structuredContent).toBeUndefined();
  });

  it('для 2025-06-18 отдаёт structuredContent без дублирования JSON в content', async () => {
    mockGetAgentStatus.mockResolvedValue(result);

    const response = await POST(
      callTool('get_agent_status', {}, 15, {
        'mcp-protocol-version': '2025-06-18',
      })
    );
    const payload = (await response.json()) as {
      result: { content: unknown[]; structuredContent: unknown };
    };

    expect(payload.result.structuredContent).toEqual(result);
    expect(payload.result.content).toEqual([]);
  });
});

describe('MCP: версия протокола', () => {
  it('без заголовка используется версия по умолчанию', async () => {
    const response = await POST(rpc({ jsonrpc: '2.0', id: 2, method: 'initialize' }));
    const payload = (await response.json()) as { result: { protocolVersion: string } };

    expect(payload.result.protocolVersion).toBe('2025-03-26');
    expect(response.headers.get('mcp-protocol-version')).toBe('2025-03-26');
  });

  it('версия из заголовка согласуется и возвращается в initialize', async () => {
    const response = await POST(
      rpc({ jsonrpc: '2.0', id: 3, method: 'initialize' }, {
        'mcp-protocol-version': '2025-06-18',
      })
    );
    const payload = (await response.json()) as { result: { protocolVersion: string } };

    expect(payload.result.protocolVersion).toBe('2025-06-18');
    expect(response.headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  it('initialize учитывает params.protocolVersion без заголовка', async () => {
    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 31,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      })
    );
    const payload = (await response.json()) as { result: { protocolVersion: string } };

    expect(response.status).toBe(200);
    expect(payload.result.protocolVersion).toBe('2025-06-18');
    expect(response.headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  it('params.protocolVersion в initialize важнее заголовка', async () => {
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 32,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18' },
        },
        { 'mcp-protocol-version': '2025-03-26' }
      )
    );
    const payload = (await response.json()) as { result: { protocolVersion: string } };

    expect(payload.result.protocolVersion).toBe('2025-06-18');
    expect(response.headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  it('неподдерживаемый params.protocolVersion в initialize → 200 и новейшая поддерживаемая', async () => {
    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 33,
        method: 'initialize',
        params: { protocolVersion: '2026-07-28' },
      })
    );
    const payload = (await response.json()) as { result: { protocolVersion: string } };

    expect(response.status).toBe(200);
    expect(payload.result.protocolVersion).toBe('2025-06-18');
    expect(response.headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  it('остальные методы игнорируют params.protocolVersion без заголовка', async () => {
    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 34,
        method: 'ping',
        params: { protocolVersion: '2025-06-18' },
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-protocol-version')).toBe('2025-03-26');
  });

  it('неподдерживаемая версия отклоняется с 400 и списком версий', async () => {
    const response = await POST(
      rpc({ jsonrpc: '2.0', id: 4, method: 'initialize' }, {
        'mcp-protocol-version': '2020-01-01',
      })
    );

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: { message: string; data: { requested: string; supported: string[] } };
    };
    expect(payload.error.message).toContain('2020-01-01');
    expect(payload.error.data.requested).toBe('2020-01-01');
    expect(payload.error.data.supported).toContain('2025-03-26');
    expect(payload.error.data.supported).toContain('2025-06-18');
  });
});

describe('MCP: 429 и Retry-After', () => {
  it('превышение общего лимита запросов даёт 429 с Retry-After', async () => {
    mockAssertAgentRequest.mockRejectedValue(
      new DomainError(429, 'request_rate_limit', 'Rate limit exceeded', 60)
    );

    const response = await POST(callTool('get_agent_status', {}, 5));

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    const payload = (await response.json()) as {
      error: { data: { type: string; retryable: boolean; suggested_action: string } };
    };
    expect(payload.error.data).toMatchObject({
      type: 'request_rate_limit',
      retryable: true,
    });
    expect(payload.error.data.suggested_action).toMatch(/Retry-After/);
    expect(mockGetAgentStatus).not.toHaveBeenCalled();
  });

  it('лимит create_task из домена тоже уходит как 429 с Retry-After', async () => {
    mockCreateTask.mockRejectedValue(
      new DomainError(
        429,
        'task_creation_rate_limit',
        'Rate limit exceeded: max 50 tasks/min per agent. Retry after 60s.',
        60
      )
    );

    const response = await POST(callTool('create_task', { title: 'Задача' }, 6));

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    const payload = (await response.json()) as {
      error: { data: { type: string; retryable: boolean; suggested_action: string } };
    };
    expect(payload.error.data).toMatchObject({
      type: 'task_creation_rate_limit',
      retryable: true,
    });
    expect(payload.error.data.suggested_action).toMatch(/60 seconds/);
  });
});

describe('MCP: лимит размера тела', () => {
  it('тело больше лимита отклоняется с 413 до аутентификации', async () => {
    process.env.MCP_MAX_BODY_BYTES = '512';

    const response = await POST(
      callTool('create_task', { title: 'x'.repeat(2000) }, 7)
    );

    expect(response.status).toBe(413);
    const payload = (await response.json()) as {
      error: { data: { type: string; retryable: boolean; suggested_action: string } };
    };
    expect(payload.error.data).toMatchObject({
      type: 'payload_too_large',
      retryable: false,
    });
    expect(payload.error.data.suggested_action).toMatch(/Reduce/i);
    expect(mockAssertAgentRequest).not.toHaveBeenCalled();
    expect(mockCreateTask).not.toHaveBeenCalled();
  });

  it('объявленный Content-Length больше лимита отклоняется с 413', async () => {
    process.env.MCP_MAX_BODY_BYTES = '512';

    const response = await POST(
      rpc({ jsonrpc: '2.0', id: 8, method: 'ping' }, {
        'content-length': '999999',
      })
    );

    expect(response.status).toBe(413);
  });

  it('тело в пределах лимита проходит', async () => {
    process.env.MCP_MAX_BODY_BYTES = '4096';

    const response = await POST(callTool('get_agent_status', {}, 9));

    expect(response.status).toBe(200);
    expect(mockGetAgentStatus).toHaveBeenCalledTimes(1);
  });
});

describe('MCP: валидация аргументов по inputSchema', () => {
  it('отсутствующий обязательный аргумент отклоняется с 400 до домена', async () => {
    const response = await POST(callTool('create_task', {}, 10));

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: { data: { type: string; issues: string[]; retryable: boolean; suggested_action: string } };
    };
    expect(payload.error.data).toMatchObject({
      type: 'invalid_params',
      retryable: false,
    });
    expect(payload.error.data.suggested_action).toMatch(/Fix/i);
    expect(payload.error.data.issues.join(' ')).toContain('title');
    expect(mockCreateTask).not.toHaveBeenCalled();
  });

  it('значение вне enum отклоняется с 400 до домена', async () => {
    const response = await POST(
      callTool('create_task', { title: 'Задача', priority: 'urgent' }, 11)
    );

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: { data: { type: string; issues: string[] } };
    };
    expect(payload.error.data.type).toBe('invalid_params');
    expect(payload.error.data.issues.join(' ')).toContain('priority');
    expect(mockCreateTask).not.toHaveBeenCalled();
  });

  it('неверный тип аргумента отклоняется с 400 до домена', async () => {
    const response = await POST(callTool('find_tasks', { query: 'x', limit: 'many' }, 12));

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: { data: { type: string; issues: string[] } };
    };
    expect(payload.error.data.type).toBe('invalid_params');
    expect(payload.error.data.issues.join(' ')).toContain('limit');
  });

  it('корректные аргументы доходят до домена', async () => {
    const response = await POST(callTool('create_task', { title: 'Задача' }, 13));

    expect(response.status).toBe(200);
    expect(mockCreateTask).toHaveBeenCalledTimes(1);
    const args = mockCreateTask.mock.calls[0][0];
    expect(args.title).toBe('Задача');
  });

  it('объявленный idempotency_key проходит валидацию', async () => {
    const response = await POST(
      callTool('create_task', { title: 'Задача', idempotency_key: 'k-1' }, 14)
    );

    expect(response.status).toBe(200);
    expect(mockCreateTask).toHaveBeenCalledTimes(1);
  });
});

describe('MCP: единый конверт invalid_params', () => {
  it('неизвестный инструмент → HTTP 400, -32602, invalid_params', async () => {
    const response = await POST(callTool('unknown_tool', {}, 16));

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: {
        code: number;
        message: string;
        data: { type: string; http_status: number; issues: string[] };
      };
    };
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain('Unknown tool: unknown_tool');
    expect(payload.error.data.type).toBe('invalid_params');
    expect(payload.error.data.http_status).toBe(400);
    expect(payload.error.data.issues.join(' ')).toContain('unknown_tool');
    expect(mockGetAgentStatus).not.toHaveBeenCalled();
    expect(mockRecordToolUsage).toHaveBeenCalled();
  });

  it('отсутствующий params.name даёт тот же конверт', async () => {
    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: { arguments: {} },
      })
    );

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: {
        code: number;
        data: { type: string; http_status: number; issues: string[] };
      };
    };
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.data.type).toBe('invalid_params');
    expect(payload.error.data.http_status).toBe(400);
    expect(payload.error.data.issues.join(' ')).toContain('name');
  });

  it('неизвестный инструмент при ограниченном ключе тоже invalid_params', async () => {
    mockAssertAgentRequest.mockRejectedValue(
      new DomainError(403, 'tool_not_permitted', 'Tool is not permitted for this API key.')
    );

    const response = await POST(callTool('unknown_tool', {}, 18));

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: {
        code: number;
        data: { type: string; http_status: number; issues: string[] };
      };
    };
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.data.type).toBe('invalid_params');
    expect(payload.error.data.issues.join(' ')).toContain('unknown_tool');
  });
});
