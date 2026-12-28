import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertAgentRequest: vi.fn(),
  resolveAgentWorkerId: vi.fn(),
  recordToolUsage: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  createTasks: vi.fn(),
  updateTasks: vi.fn(),
  moveTask: vi.fn(),
  deleteTask: vi.fn(),
  escalateTask: vi.fn(),
  handoffTask: vi.fn(),
  addRelation: vi.fn(),
  removeRelation: vi.fn(),
  addComment: vi.fn(),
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
vi.mock('@core/domain/agent/createTask', () => ({ createTask: mocks.createTask }));
vi.mock('@core/domain/agent/updateTask', () => ({ updateTask: mocks.updateTask }));
vi.mock('@core/domain/agent/createTasks', () => ({ createTasks: mocks.createTasks }));
vi.mock('@core/domain/agent/updateTasks', () => ({ updateTasks: mocks.updateTasks }));
vi.mock('@core/domain/agent/moveTask', () => ({ moveTask: mocks.moveTask }));
vi.mock('@core/domain/agent/deleteTask', () => ({ deleteTask: mocks.deleteTask }));
vi.mock('@core/domain/agent/escalateTask', () => ({ escalateTask: mocks.escalateTask }));
vi.mock('@core/domain/agent/handoffTask', () => ({ handoffTask: mocks.handoffTask }));
vi.mock('@core/domain/agent/addRelation', () => ({ addRelation: mocks.addRelation }));
vi.mock('@core/domain/agent/removeRelation', () => ({ removeRelation: mocks.removeRelation }));
vi.mock('@core/domain/agent/addComment', () => ({ addComment: mocks.addComment }));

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

const cases = [
  { tool: 'create_task', mock: mocks.createTask, args: { title: 'T' } },
  { tool: 'update_task', mock: mocks.updateTask, args: { task_id: TASK_ID, version: 1, title: 'T2' } },
  { tool: 'create_tasks', mock: mocks.createTasks, args: { tasks: [{ title: 'T' }] } },
  {
    tool: 'update_tasks',
    mock: mocks.updateTasks,
    args: { updates: [{ task_id: TASK_ID, version: 1, title: 'T2' }] },
  },
  { tool: 'move_task', mock: mocks.moveTask, args: { task_id: TASK_ID, target_column: 'review', version: 1 } },
  { tool: 'delete_task', mock: mocks.deleteTask, args: { task_id: TASK_ID, version: 1 } },
  { tool: 'escalate_task', mock: mocks.escalateTask, args: { task_id: TASK_ID, reason: 'out_of_scope' } },
  {
    tool: 'handoff_task',
    mock: mocks.handoffTask,
    args: { task_id: TASK_ID, target_agent: 'AgentB', handoff_notes: 'notes' },
  },
  {
    tool: 'add_relation',
    mock: mocks.addRelation,
    args: { task_id: TASK_ID, related_task_id: RELATED_ID, direction: 'blocked_by' },
  },
  {
    tool: 'remove_relation',
    mock: mocks.removeRelation,
    args: { task_id: TASK_ID, related_task_id: RELATED_ID, direction: 'blocked_by' },
  },
  { tool: 'add_comment', mock: mocks.addComment, args: { task_id: TASK_ID, body: 'Привет' } },
];

function call(tool: string, args: Record<string, unknown>) {
  return POST(
    new Request('https://onitask.example/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: { ...args, dry_run: true } },
      }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertAgentRequest.mockResolvedValue(CTX);
  mocks.resolveAgentWorkerId.mockResolvedValue('w-agent');
  mocks.recordToolUsage.mockResolvedValue(undefined);
  for (const item of cases) {
    item.mock.mockResolvedValue({
      success: true,
      dry_run: true,
      preview: { action: item.tool },
    });
  }
});

describe('MCP tools/call: dry_run доходит до домена для всех 9 инструментов', () => {
  it.each(cases)('$tool передаёт dry_run=true и возвращает preview', async ({ tool, mock, args }) => {
    const response = await call(tool, args);
    const payload = (await response.json()) as {
      result?: { structuredContent?: unknown; isError?: boolean };
      error?: unknown;
    };

    expect(payload.error).toBeUndefined();
    expect(payload.result?.isError).toBeFalsy();
    expect(mock).toHaveBeenCalledWith(expect.objectContaining({ dry_run: true }));
    expect(payload.result?.structuredContent).toEqual({
      success: true,
      dry_run: true,
      preview: { action: tool },
    });
  });
});
