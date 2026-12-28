import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertAgentRequest: vi.fn(),
  resolveAgentWorkerId: vi.fn(),
  recordToolUsage: vi.fn(),
  createTasks: vi.fn(),
  updateTasks: vi.fn(),
  getSubtasks: vi.fn(),
}));

vi.mock('@core/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/mcpAuth')>();
  return {
    ...actual,
    assertAgentRequest: mocks.assertAgentRequest,
    resolveAgentWorkerId: mocks.resolveAgentWorkerId,
  };
});
vi.mock('@core/shared/toolUsage', () => ({ recordToolUsage: mocks.recordToolUsage }));
vi.mock('@core/domain/agent/createTasks', () => ({ createTasks: mocks.createTasks }));
vi.mock('@core/domain/agent/updateTasks', () => ({ updateTasks: mocks.updateTasks }));
vi.mock('@core/domain/agent/getSubtasks', () => ({ getSubtasks: mocks.getSubtasks }));

import { POST } from '@/app/api/mcp/route';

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

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const RELATED_ID = '21111111-2111-4111-8111-111111111111';

function rpcRequest(body: Record<string, unknown>) {
  return new Request('https://onitask.example/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify(body),
  });
}

function callTool(name: string, args: Record<string, unknown>) {
  return POST(
    rpcRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertAgentRequest.mockResolvedValue(CTX);
  mocks.resolveAgentWorkerId.mockResolvedValue('w-agent');
  mocks.recordToolUsage.mockResolvedValue(undefined);
  mocks.createTasks.mockResolvedValue({
    success: true,
    results: [],
    created_count: 0,
    failed_count: 0,
  });
  mocks.updateTasks.mockResolvedValue({
    success: true,
    results: [],
    updated_count: 0,
    failed_count: 0,
  });
  mocks.getSubtasks.mockResolvedValue({ success: true, results: [] });
});

describe('MCP: пакетные инструменты ONIT-93', () => {
  it('tools/list отдаёт create_tasks/update_tasks с dry_run и idempotency_key, get_subtasks с task_ids', async () => {
    const response = await POST(
      rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    );
    const payload = (await response.json()) as {
      result: { tools: Array<Record<string, any>> };
    };
    const tools = payload.result.tools;

    for (const name of ['create_tasks', 'update_tasks']) {
      const tool = tools.find((item) => item.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false });
      expect(tool?.inputSchema.properties.idempotency_key, name).toBeTruthy();
      expect(tool?.inputSchema.properties.dry_run, name).toBeTruthy();
      expect(tool?.outputSchema, name).toBeTruthy();
    }
    const createTool = tools.find((item) => item.name === 'create_tasks');
    expect(createTool?.inputSchema.properties.tasks).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 50,
    });
    expect(createTool?.inputSchema.required).toContain('tasks');

    const getTool = tools.find((item) => item.name === 'get_subtasks');
    expect(getTool?.inputSchema.properties.task_ids).toMatchObject({
      type: 'array',
      maxItems: 50,
    });
    expect(getTool?.inputSchema.required).toBeUndefined();
  });

  it('create_tasks передаёт tasks и dry_run в домен', async () => {
    const response = await callTool('create_tasks', {
      tasks: [{ title: 'A', temp_key: 'a' }, { title: 'B', blocked_by: 'a' }],
      dry_run: true,
    });
    expect(response.status).toBe(200);
    expect(mocks.createTasks).toHaveBeenCalledWith(
      expect.objectContaining({
        tasks: [{ title: 'A', temp_key: 'a' }, { title: 'B', blocked_by: 'a' }],
        dry_run: true,
      }),
    );
  });

  it('update_tasks принимает алиас tasks и передаёт его как updates', async () => {
    const response = await callTool('update_tasks', {
      tasks: [{ task_id: TASK_ID, version: 1, title: 'X' }],
    });
    expect(response.status).toBe(200);
    expect(mocks.updateTasks).toHaveBeenCalledWith(
      expect.objectContaining({
        updates: [{ task_id: TASK_ID, version: 1, title: 'X' }],
      }),
    );
  });

  it('create_tasks с 51 элементом отклоняется 400 до домена', async () => {
    const tasks = Array.from({ length: 51 }, (_, i) => ({ title: `T${i}` }));
    const response = await callTool('create_tasks', { tasks });
    const payload = (await response.json()) as {
      error?: { code?: number; data?: { type?: string } };
    };
    expect(response.status).toBe(400);
    expect(payload.error?.code).toBe(-32602);
    expect(payload.error?.data?.type).toBe('invalid_params');
    expect(mocks.createTasks).not.toHaveBeenCalled();
  });

  it('get_subtasks передаёт task_ids в домен', async () => {
    const response = await callTool('get_subtasks', { task_ids: [TASK_ID, RELATED_ID] });
    expect(response.status).toBe(200);
    expect(mocks.getSubtasks).toHaveBeenCalledWith(
      expect.objectContaining({ task_ids: [TASK_ID, RELATED_ID] }),
    );
  });
});
