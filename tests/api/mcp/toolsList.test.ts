import { describe, expect, it, vi, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

import { POST } from '@/app/api/mcp/route';

const REPO_ROOT = resolve(__dirname, '../../..');

function rpcRequest(body: Record<string, unknown>) {
  return new Request('https://onitask.example/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Агентская поверхность без инструментов подзадач (2026-12-13).
 *
 * Подзадачи заводит и закрывает человек. Инструменты create_subtask и
 * complete_subtask убраны с обеих транспортов (MCP tools/list и REST
 * /api/agent/*): агент их забывал закрывать, и пользы от них было меньше,
 * чем вреда — основная задача отвлекалась на «свои» подпункты.
 */
describe('MCP: инструменты подзадач убраны с агентской поверхности', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAssertAgentRequest.mockResolvedValue({
      workspaceId: 'ws-1',
      agentName: 'TestAgent',
      keyAgentName: 'TestAgent',
      allowedTools: 'all',
      canSendMessages: true,
      maxTasksPerMinute: 50,
      keyHash: 'hash',
      keyOwnerWorkerId: 'w-1',
      keyOwnerRole: 'member',
    });
    mockResolveAgentWorkerId.mockResolvedValue('w-agent');
    mockRecordToolUsage.mockResolvedValue(undefined);
  });

  it('tools/list не отдаёт create_subtask и complete_subtask', async () => {
    const response = await POST(
      rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = payload.result.tools.map((tool) => tool.name);
    expect(names).not.toContain('create_subtask');
    expect(names).not.toContain('complete_subtask');
    // Чтение подзадач остаётся: агент видит подпункты задачи.
    expect(names).toContain('get_subtasks');
    // ONIT-93: пакетные инструменты добавлены, create_subtasks по-прежнему нет.
    expect(names).toContain('create_tasks');
    expect(names).toContain('update_tasks');
    expect(names).not.toContain('create_subtasks');
  });

  it('вызов create_subtask отклоняется как неизвестный инструмент', async () => {
    const response = await POST(
      rpcRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'create_subtask', arguments: { parent_task_id: 't-1', title: 'Подзадача' } },
      }),
    );

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      error: {
        code: number;
        message: string;
        data: { type: string; http_status: number; issues: string[] };
      };
    };
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain('create_subtask');
    expect(payload.error.data.type).toBe('invalid_params');
    expect(payload.error.data.http_status).toBe(400);
    expect(payload.error.data.issues.join(' ')).toContain('create_subtask');
    // Вызов не дошёл до домена: подзадача не создана, но в журнал попал.
    expect(mockRecordToolUsage).toHaveBeenCalled();
  });

  it('REST-маршруты агента для подзадач удалены', () => {
    expect(
      existsSync(join(REPO_ROOT, 'src', 'app', 'api', 'agent', 'create_subtask', 'route.ts')),
    ).toBe(false);
    expect(
      existsSync(join(REPO_ROOT, 'src', 'app', 'api', 'agent', 'complete_subtask', 'route.ts')),
    ).toBe(false);
  });
});
