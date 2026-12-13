import { describe, expect, it, vi, beforeEach } from 'vitest';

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
vi.mock('@core/domain/agent/getAgentStatus', () => ({ getAgentStatus: mockGetAgentStatus }));
vi.mock('@core/domain/agent/createTask', () => ({ createTask: mockCreateTask }));

import { POST } from '@/app/api/mcp/route';
import { DomainError } from '@core/shared/mcpAuth';

/**
 * Протокол MCP: Origin, аннотации инструментов, outputSchema, isError, тайминги.
 *
 * Проверяем поведением, а не текстом: аннотации и схемы читаются из ответа
 * tools/list, соответствие structuredContent проверяется по фактическому
 * результату домена, ошибка инструмента проверяется настоящим вызовом.
 */

const CTX = {
  workspaceId: 'ws-1',
  agentName: 'TestAgent',
  keyAgentName: 'TestAgent',
  allowedTools: 'all',
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyOwnerWorkerId: 'w-1',
  keyOwnerRole: 'member',
};

function rpc(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Request('https://onitask.example/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** Минимальный валидатор подмножества JSON Schema, которое мы объявляем. */
function validateAgainst(
  schema: Record<string, any> | undefined,
  value: unknown,
  path = '$',
): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const errors: string[] = [];

  const types: string[] = Array.isArray(schema.type)
    ? schema.type
    : schema.type
      ? [schema.type]
      : [];
  if (types.length > 0) {
    const actual = Array.isArray(value)
      ? 'array'
      : value === null
        ? 'null'
        : typeof value;
    const matches = types.some((type) => {
      if (type === 'number') return actual === 'number';
      if (type === 'integer') return actual === 'number' && Number.isInteger(value);
      return type === actual;
    });
    if (!matches) {
      errors.push(`${path}: ожидался ${types.join('|')}, получено ${actual}`);
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: значение не входит в enum`);
  }

  if (schema.properties && value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record)) errors.push(`${path}.${key}: обязательное поле отсутствует`);
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (key in record) {
        errors.push(
          ...validateAgainst(sub as Record<string, any>, record[key], `${path}.${key}`),
        );
      }
    }
  }

  if (schema.items && Array.isArray(value)) {
    value.forEach((item, index) => {
      errors.push(
        ...validateAgainst(schema.items as Record<string, any>, item, `${path}[${index}]`),
      );
    });
  }

  return errors;
}

async function toolsList() {
  const response = await POST(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  const payload = (await response.json()) as {
    result: { tools: Array<Record<string, any>> };
  };
  return payload.result.tools;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAssertAgentRequest.mockResolvedValue(CTX);
  mockResolveAgentWorkerId.mockResolvedValue('w-agent');
  mockRecordToolUsage.mockResolvedValue(undefined);
});

describe('MCP: Origin (DNS rebinding)', () => {
  it('клиент без Origin проходит (агентский рантайм не браузер)', async () => {
    const response = await POST(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect(response.status).toBe(200);
  });

  it('доверенный Origin проходит', async () => {
    const response = await POST(
      rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
        origin: 'https://onitask.vercel.app',
      }),
    );
    expect(response.status).toBe(200);
  });

  it('чужой Origin отклоняется с 403 и типом origin_not_allowed', async () => {
    const response = await POST(
      rpc({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, {
        origin: 'https://evil.example',
      }),
    );

    expect(response.status).toBe(403);
    const payload = (await response.json()) as {
      id: number;
      error: { message: string; data?: { type?: string } };
    };
    expect(payload.error.data?.type).toBe('origin_not_allowed');
    expect(payload.error.message).toContain('evil.example');
  });
});

describe('MCP: аннотации инструментов', () => {
  it('у каждого инструмента есть annotations', async () => {
    const tools = await toolsList();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toBeTruthy();
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations.destructiveHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations.idempotentHint, tool.name).toBe('boolean');
    }
  });

  it('инструменты чтения помечены readOnlyHint', async () => {
    const tools = await toolsList();
    const readOnly = [
      'get_tasks_by_column',
      'find_tasks',
      'get_workspace_settings',
      'get_task_context',
      'get_task_comments',
      'get_subtasks',
      'get_agent_status',
    ];
    for (const name of readOnly) {
      const tool = tools.find((item) => item.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool?.annotations.readOnlyHint, name).toBe(true);
    }
  });

  it('удаляющие инструменты помечены destructiveHint', async () => {
    const tools = await toolsList();
    for (const name of ['delete_task', 'undo']) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.annotations.destructiveHint, name).toBe(true);
    }
  });
});

describe('MCP: outputSchema соответствует structuredContent', () => {
  it('схема get_agent_status описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'get_agent_status')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();

    mockGetAgentStatus.mockResolvedValue({
      success: true,
      agent_name: 'TestAgent',
      quota: {
        work: { used: 1, max: 100, remaining: 99 },
        board: { used: 2, max: 500, remaining: 498 },
        resets_at: '2026-12-14T00:00:00.000Z',
      },
      counted_tools: { work: ['create_task'], board: ['update_task'] },
    });

    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_agent_status', arguments: {} },
      }),
    );
    const payload = (await response.json()) as {
      result: { structuredContent: unknown };
    };

    expect(validateAgainst(schema, payload.result.structuredContent)).toEqual([]);
  });

  it('схема create_task описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'create_task')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();

    mockCreateTask.mockResolvedValue({
      success: true,
      task: {
        task_id: 't-1',
        task_number: 41,
        full_id: 'ALP-41',
        title: 'Задача',
        column: 'backlog',
        created_at: '2026-12-13T10:00:00.000Z',
        version: 0,
        relation_created: false,
      },
    });

    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'create_task', arguments: { title: 'Задача' } },
      }),
    );
    const payload = (await response.json()) as {
      result: { structuredContent: unknown };
    };

    expect(validateAgainst(schema, payload.result.structuredContent)).toEqual([]);
  });
});

describe('MCP: ошибки инструмента', () => {
  it('бизнес-ошибка приходит результатом с isError, а не сбоем протокола', async () => {
    mockGetAgentStatus.mockRejectedValue(
      new DomainError(422, 'quota_exceeded', 'Quota exceeded'),
    );

    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_agent_status', arguments: {} },
      }),
    );
    const payload = (await response.json()) as {
      error?: unknown;
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };

    expect(payload.error).toBeUndefined();
    expect(payload.result?.isError).toBe(true);
    expect(payload.result?.content?.[0].text).toContain('quota_exceeded');
  });

  it('ошибка доступа остаётся JSON-RPC-ошибкой (клиент обязан починить конфиг)', async () => {
    mockAssertAgentRequest.mockRejectedValue(
      new DomainError(401, 'unauthorized', 'Missing, invalid or revoked API key.'),
    );

    const response = await POST(
      rpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_agent_status', arguments: {} },
      }),
    );
    const payload = (await response.json()) as {
      error?: { message: string; data?: { type?: string } };
      result?: unknown;
    };

    expect(payload.result).toBeUndefined();
    expect(payload.error?.data?.type).toBe('unauthorized');
  });
});

describe('MCP: журнал вызовов', () => {
  it('время вызова попадает в agent_tool_usage', async () => {
    mockGetAgentStatus.mockResolvedValue({ success: true });

    await POST(
      rpc({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'get_agent_status', arguments: {} },
      }),
    );

    expect(mockRecordToolUsage).toHaveBeenCalledTimes(1);
    const call = mockRecordToolUsage.mock.calls[0][0];
    expect(call.tool).toBe('get_agent_status');
    expect(call.transport).toBe('mcp');
    expect(typeof call.duration_ms).toBe('number');
    expect(call.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('упавший в домене вызов тоже попадает в журнал', async () => {
    mockGetAgentStatus.mockRejectedValue(
      new DomainError(500, 'internal_error', 'boom'),
    );

    await POST(
      rpc({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'get_agent_status', arguments: {} },
      }),
    );

    expect(mockRecordToolUsage).toHaveBeenCalledTimes(1);
  });
});
