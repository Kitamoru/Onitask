import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockAssertAgentRequest = vi.hoisted(() => vi.fn());
const mockResolveAgentWorkerId = vi.hoisted(() => vi.fn());
const mockRecordToolUsage = vi.hoisted(() => vi.fn());
const mockGetAgentStatus = vi.hoisted(() => vi.fn());
const mockCreateTask = vi.hoisted(() => vi.fn());
const mockCreateTasks = vi.hoisted(() => vi.fn());
const mockUpdateTasks = vi.hoisted(() => vi.fn());
const mockGetSubtasks = vi.hoisted(() => vi.fn());
const mockHandoffTask = vi.hoisted(() => vi.fn());
const mockSendMessageToChat = vi.hoisted(() => vi.fn());
const mockGetTaskContext = vi.hoisted(() => vi.fn());
const mockGetTaskComments = vi.hoisted(() => vi.fn());
const mockAddRelation = vi.hoisted(() => vi.fn());
const mockRemoveRelation = vi.hoisted(() => vi.fn());
const mockOpsLeaseCore = vi.hoisted(() => vi.fn());
const mockOpsHeartbeatCore = vi.hoisted(() => vi.fn());
const mockOpsTerminalCore = vi.hoisted(() => vi.fn());
const mockOpsAckCore = vi.hoisted(() => vi.fn());
const mockOpsNackCore = vi.hoisted(() => vi.fn());
const mockSearchDocs = vi.hoisted(() => vi.fn());
const mockGetDoc = vi.hoisted(() => vi.fn());
const mockQueryBoardAnalytics = vi.hoisted(() => vi.fn());
const mockCreateReport = vi.hoisted(() => vi.fn());
const mockSaveReport = vi.hoisted(() => vi.fn());
const mockListReports = vi.hoisted(() => vi.fn());
const mockScheduleReport = vi.hoisted(() => vi.fn());
const mockListReportSchedules = vi.hoisted(() => vi.fn());
const mockCancelReportSchedule = vi.hoisted(() => vi.fn());
const mockGetTaskRelations = vi.hoisted(() => vi.fn());
const mockSearchWorkspace = vi.hoisted(() => vi.fn());
const mockReadTaskAttachment = vi.hoisted(() => vi.fn());
const mockGetSprints = vi.hoisted(() => vi.fn());
const mockGetActiveSprint = vi.hoisted(() => vi.fn());
const mockGetSprintReport = vi.hoisted(() => vi.fn());
const mockSuggestSprintScope = vi.hoisted(() => vi.fn());
const mockListCalendarEvents = vi.hoisted(() => vi.fn());
const mockGetCalendarConnectionStatus = vi.hoisted(() => vi.fn());
const mockCreateCalendarEvent = vi.hoisted(() => vi.fn());
const mockUpdateCalendarEvent = vi.hoisted(() => vi.fn());
const mockDeleteCalendarEvent = vi.hoisted(() => vi.fn());
const mockUpdateCalendarReminder = vi.hoisted(() => vi.fn());
const mockListTaskTemplates = vi.hoisted(() => vi.fn());
const mockCreateTaskTemplate = vi.hoisted(() => vi.fn());
const mockApplyTaskTemplate = vi.hoisted(() => vi.fn());
const mockListRecurringTasks = vi.hoisted(() => vi.fn());
const mockCreateRecurringTask = vi.hoisted(() => vi.fn());
const mockCancelRecurringTask = vi.hoisted(() => vi.fn());
const mockAttachTaskFile = vi.hoisted(() => vi.fn());
const mockUpdateDocSection = vi.hoisted(() => vi.fn());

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
vi.mock('@core/domain/agent/createTasks', () => ({ createTasks: mockCreateTasks }));
vi.mock('@core/domain/agent/updateTasks', () => ({ updateTasks: mockUpdateTasks }));
vi.mock('@core/domain/agent/getSubtasks', () => ({ getSubtasks: mockGetSubtasks }));
vi.mock('@core/domain/agent/handoffTask', () => ({ handoffTask: mockHandoffTask }));
vi.mock('@core/domain/agent/sendMessageToChat', () => ({ sendMessageToChat: mockSendMessageToChat }));
vi.mock('@core/domain/agent/getTaskContext', () => ({ getTaskContext: mockGetTaskContext }));
vi.mock('@core/domain/agent/getTaskComments', () => ({ getTaskComments: mockGetTaskComments }));
vi.mock('@core/domain/agent/addRelation', () => ({ addRelation: mockAddRelation }));
vi.mock('@core/domain/agent/removeRelation', () => ({ removeRelation: mockRemoveRelation }));
vi.mock('@core/domain/agent/searchDocs', () => ({ searchDocs: mockSearchDocs }));
vi.mock('@core/domain/agent/getDoc', () => ({ getDoc: mockGetDoc }));
vi.mock('@core/domain/agent/queryBoardAnalytics', () => ({ queryBoardAnalytics: mockQueryBoardAnalytics }));
vi.mock('@core/domain/agent/createReport', () => ({ createReport: mockCreateReport }));
vi.mock('@core/domain/agent/saveReport', () => ({ saveReport: mockSaveReport }));
vi.mock('@core/domain/agent/listReports', () => ({ listReports: mockListReports }));
vi.mock('@core/domain/agent/scheduleReport', () => ({ scheduleReport: mockScheduleReport }));
vi.mock('@core/domain/agent/listReportSchedules', () => ({ listReportSchedules: mockListReportSchedules }));
vi.mock('@core/domain/agent/cancelReportSchedule', () => ({ cancelReportSchedule: mockCancelReportSchedule }));
vi.mock('@core/domain/agent/getTaskRelations', () => ({ getTaskRelations: mockGetTaskRelations }));
vi.mock('@core/domain/agent/searchWorkspace', () => ({ searchWorkspace: mockSearchWorkspace }));
vi.mock('@core/domain/agent/readTaskAttachment', () => ({ readTaskAttachment: mockReadTaskAttachment }));
vi.mock('@core/domain/agent/sprintTools', () => ({
  getSprints: mockGetSprints,
  getActiveSprint: mockGetActiveSprint,
  getSprintReport: mockGetSprintReport,
  suggestSprintScope: mockSuggestSprintScope,
}));
vi.mock('@core/domain/agent/calendarTools', () => ({
  listCalendarEvents: mockListCalendarEvents,
  getCalendarConnectionStatus: mockGetCalendarConnectionStatus,
  createCalendarEvent: mockCreateCalendarEvent,
  updateCalendarEvent: mockUpdateCalendarEvent,
  deleteCalendarEvent: mockDeleteCalendarEvent,
  updateCalendarReminder: mockUpdateCalendarReminder,
}));
vi.mock('@core/domain/agent/taskTemplateTools', () => ({
  listTaskTemplates: mockListTaskTemplates,
  createTaskTemplate: mockCreateTaskTemplate,
  applyTaskTemplate: mockApplyTaskTemplate,
}));
vi.mock('@core/domain/agent/recurringTaskTools', () => ({
  listRecurringTasks: mockListRecurringTasks,
  createRecurringTask: mockCreateRecurringTask,
  cancelRecurringTask: mockCancelRecurringTask,
}));
vi.mock('@core/domain/agent/attachTaskFile', () => ({ attachTaskFile: mockAttachTaskFile }));
vi.mock('@core/domain/agent/updateDocSection', () => ({ updateDocSection: mockUpdateDocSection }));
vi.mock('@core/shared/opsTools', () => ({
  opsLeaseCore: mockOpsLeaseCore,
  opsHeartbeatCore: mockOpsHeartbeatCore,
  opsTerminalCore: mockOpsTerminalCore,
  opsAckCore: mockOpsAckCore,
  opsNackCore: mockOpsNackCore,
}));

import { POST } from '@/app/api/mcp/route';
import { DomainError } from '@core/shared/mcpAuth';
import { quotaExceeded } from '@core/shared/errors';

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

  if (Array.isArray(schema.anyOf)) {
    const branchErrors = schema.anyOf.map((branch: Record<string, any>) =>
      validateAgainst(branch, value, path),
    );
    if (!branchErrors.some((errs) => errs.length === 0)) {
      const best = branchErrors.reduce((a, b) => (a.length <= b.length ? a : b));
      errors.push(...best);
    }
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

/** Вызов tools/call в ревизии 2025-06-18 — ответ приходит в structuredContent. */
function callToolStructured(
  name: string,
  args: Record<string, unknown>,
  id = 50,
) {
  return rpc(
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    { 'mcp-protocol-version': '2025-06-18' },
  );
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
      'search_docs',
      'get_doc',
      'query_board_analytics',
      'list_reports',
      'list_report_schedules',
      'get_task_relations',
      'search_workspace',
      'read_task_attachment',
      'get_sprints',
      'get_active_sprint',
      'get_sprint_report',
      'suggest_sprint_scope',
      'list_calendar_events',
      'get_calendar_connection_status',
      'list_task_templates',
      'list_recurring_tasks',
    ];
    for (const name of readOnly) {
      const tool = tools.find((item) => item.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool?.annotations.readOnlyHint, name).toBe(true);
    }
  });

  it('удаляющие инструменты помечены destructiveHint', async () => {
    const tools = await toolsList();
    for (const name of ['delete_task', 'undo', 'delete_calendar_event']) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.annotations.destructiveHint, name).toBe(true);
    }
  });
});

describe('MCP: outputSchema соответствует structuredContent', () => {
  it('outputSchema объявлена у каждого инструмента', async () => {
    const tools = await toolsList();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.outputSchema, tool.name).toBeTruthy();
      expect(tool.outputSchema.type, tool.name).toBe('object');
    }
  });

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
      rpc(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_agent_status', arguments: {} },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as {
      result: { structuredContent: unknown };
    };

    expect(validateAgainst(schema, payload.result.structuredContent)).toEqual([]);
  });

  it('схема query_board_analytics описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'query_board_analytics')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();
    const result = {
      success: true,
      workspace_id: 'ws-1',
      generated_at: '2027-01-01T00:00:00.000Z',
      timezone: 'UTC',
      data_as_of: '2027-01-01T00:00:00.000Z',
      period: {
        type: 'last_7_days',
        from: '2026-12-26T00:00:00.000Z',
        to: '2027-01-02T00:00:00.000Z',
        label: 'Последние 7 дней (UTC)',
        sprint_id: null,
      },
      comparison_period: null,
      metrics: { wip: { value: 2, unit: 'tasks' } },
      comparison: null,
      groups: null,
      warnings: [],
      definitions: { wip: 'Задачи в колонке in_progress' },
    };
    mockQueryBoardAnalytics.mockResolvedValue(result);
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'query_board_analytics', arguments: { metrics: ['wip'] } },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as { result?: { structuredContent?: unknown } };
    expect(payload.result?.structuredContent).toEqual(result);
    expect(validateAgainst(schema, payload.result?.structuredContent)).toEqual([]);
    expect(mockQueryBoardAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
        agentName: 'TestAgent',
        metrics: ['wip'],
      }),
    );
  });
  it('схема create_report описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'create_report')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();
    const result = {
      success: true,
      title: 'Недельный дайджест',
      format: 'xlsx',
      delivered_format: 'chat',
      markdown: 'Недельный дайджест',
      summary: { period: {}, kpis: [], tables: [], warnings: [] },
      file: null,
    };
    mockCreateReport.mockResolvedValue(result);
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'create_report', arguments: { template_id: 'weekly_digest' } },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as { result?: { structuredContent?: unknown } };
    expect(payload.result?.structuredContent).toEqual(result);
    expect(validateAgainst(schema, payload.result?.structuredContent)).toEqual([]);
    expect(mockCreateReport).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
        template_id: 'weekly_digest',
      }),
    );
  });
  it('схема schedule_report описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'schedule_report')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();
    const result = {
      success: true,
      schedule: {
        id: 's1',
        workspace_id: 'ws-1',
        report_id: 'r1',
        chat_id: 555,
        message_thread_id: null,
        format: 'chat',
        frequency: 'daily',
        day_of_week: null,
        day_of_month: null,
        time_of_day: '09:00',
        timezone: 'UTC',
        enabled: true,
        next_run_at: '2027-01-16T09:00:00.000Z',
        last_run_at: null,
        last_status: null,
        last_error: null,
        attempts: 0,
        created_by: 'w1',
        created_at: '2027-01-15T10:00:00.000Z',
        updated_at: '2027-01-15T10:00:00.000Z',
      },
    };
    mockScheduleReport.mockResolvedValue(result);
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'schedule_report',
            arguments: { report_id: 'r1', chat_id: 555, frequency: 'daily', time_of_day: '09:00' },
          },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as { result?: { structuredContent?: unknown } };
    expect(payload.result?.structuredContent).toEqual(result);
    expect(validateAgainst(schema, payload.result?.structuredContent)).toEqual([]);
    expect(mockScheduleReport).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
        report_id: 'r1',
        chat_id: 555,
        frequency: 'daily',
        time_of_day: '09:00',
      }),
    );
  });
  it('схема search_workspace описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'search_workspace')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();
    const result = {
      success: true,
      items: [{ entity: 'task', id: 't1', title: 'T', snippet: null, score: 1 }],
      counts_by_entity: { task: 1 },
      truncated: false,
      warnings: [],
    };
    mockSearchWorkspace.mockResolvedValue(result);
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'search_workspace', arguments: { query: 'релиз' } },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as { result?: { structuredContent?: unknown } };
    expect(payload.result?.structuredContent).toEqual(result);
    expect(validateAgainst(schema, payload.result?.structuredContent)).toEqual([]);
    expect(mockSearchWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
        query: 'релиз',
      }),
    );
  });
  it('схема get_sprints описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'get_sprints')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();
    const result = {
      success: true,
      sprints: [{ id: 'sp-1', name: 'Sprint', status: 'active' }],
      total: 1,
    };
    mockGetSprints.mockResolvedValue(result);
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'get_sprints', arguments: { status: 'active' } },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as { result?: { structuredContent?: unknown } };
    expect(payload.result?.structuredContent).toEqual(result);
    expect(validateAgainst(schema, payload.result?.structuredContent)).toEqual([]);
    expect(mockGetSprints).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
        status: 'active',
      }),
    );
  });
  it('схема list_calendar_events описывает реальный ответ', async () => {
    const tools = await toolsList();
    const schema = tools.find((tool) => tool.name === 'list_calendar_events')?.outputSchema;
    expect(schema, 'схема объявлена').toBeTruthy();
    const result = {
      success: true,
      timezone: 'UTC',
      from: '2027-01-15T00:00:00.000Z',
      to: '2027-01-18T00:00:00.000Z',
      total: 1,
      truncated: false,
      events: [{ id: 'ev1', title: 'Событие', provider: 'manual' }],
    };
    mockListCalendarEvents.mockResolvedValue(result);
    const response = await POST(
      rpc(
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'list_calendar_events',
            arguments: { from: '2027-01-15T00:00:00.000Z', to: '2027-01-18T00:00:00.000Z' },
          },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as { result?: { structuredContent?: unknown } };
    expect(payload.result?.structuredContent).toEqual(result);
    expect(validateAgainst(schema, payload.result?.structuredContent)).toEqual([]);
    expect(mockListCalendarEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
        from: '2027-01-15T00:00:00.000Z',
        to: '2027-01-18T00:00:00.000Z',
      }),
    );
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
      rpc(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'create_task', arguments: { title: 'Задача' } },
        },
        { 'mcp-protocol-version': '2025-06-18' },
      ),
    );
    const payload = (await response.json()) as {
      result: { structuredContent: unknown };
    };

    expect(validateAgainst(schema, payload.result.structuredContent)).toEqual([]);
  });

  it('dry_run объявлен у 11 мутирующих инструментов и не объявлен у undo/ops/read', async () => {
    const tools = await toolsList();
    const supported = [
      'create_task',
      'update_task',
      'create_tasks',
      'update_tasks',
      'move_task',
      'delete_task',
      'escalate_task',
      'handoff_task',
      'add_relation',
      'remove_relation',
      'add_comment',
    ];
    for (const name of supported) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.inputSchema.properties?.dry_run, name).toBeTruthy();
    }
    for (const name of ['undo', 'ops_lease', 'ops_terminal', 'send_message_to_chat', 'get_agent_status']) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.inputSchema.properties?.dry_run, name).toBeUndefined();
    }
  });

  it('create_task с dry_run передаёт флаг в домен, а preview проходит outputSchema', async () => {
    const dry = {
      success: true,
      dry_run: true,
      preview: { action: 'create_task', task: { title: 'Задача' } },
    };
    mockCreateTask.mockResolvedValue(dry);
    const response = await POST(
      callToolStructured('create_task', { title: 'Задача', dry_run: true }, 31),
    );
    const payload = (await response.json()) as {
      result: { structuredContent: unknown };
    };
    expect(mockCreateTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Задача', dry_run: true }),
    );
    expect(payload.result.structuredContent).toEqual(dry);
    const tools = await toolsList();
    const schema = tools.find((item) => item.name === 'create_task')?.outputSchema;
    expect(validateAgainst(schema, payload.result.structuredContent)).toEqual([]);
  });

  it('dry_run у неподдерживаемого инструмента — 400 invalid_params', async () => {
    const response = await POST(
      callToolStructured('undo', { event_id: 'event-1', dry_run: true }, 32),
    );
    const payload = (await response.json()) as {
      error?: { code?: number; message?: string; data?: { type?: string } };
    };
    expect(response.status).toBe(400);
    expect(payload.error?.code).toBe(-32602);
    expect(payload.error?.message).toContain('dry_run is not supported');
    expect(payload.error?.data?.type).toBe('invalid_params');
  });

  const TASK_ID = '11111111-1111-4111-8111-111111111111';
  const RELATED_TASK_ID = '21111111-2111-4111-8111-111111111111';
  const RUNTIME_ID = '31111111-3111-4111-8111-111111111111';
  const EXECUTION_ID = '41111111-4111-4111-8111-111111111111';

  const remainingTools = [
    {
      tool: 'handoff_task',
      args: {
        task_id: TASK_ID,
        target_agent: 'AgentB',
        handoff_notes: 'Передаю задачу',
      },
      mock: mockHandoffTask,
      result: {
        success: true,
        task_id: TASK_ID,
        handed_off_to: 'AgentB',
        new_column: 'review',
        version: 4,
      },
    },
    {
      tool: 'send_message_to_chat',
      args: { chat_id: 12345, text: 'Привет' },
      mock: mockSendMessageToChat,
      result: { success: true, message_id: 0 },
    },
    {
      tool: 'get_task_context',
      args: { task_id: TASK_ID },
      mock: mockGetTaskContext,
      result: {
        success: true,
        task: {
          id: TASK_ID,
          full_id: 'ALP-1',
          task_number: 1,
          title: 'Задача',
          description: null,
          column: 'in_progress',
          priority: 'medium',
          assigned_to: null,
          reviewer_id: null,
          is_blocked: false,
          is_inbox: false,
          needs_human: false,
          escalation_reason: null,
          deadline: null,
          version: 2,
          metadata: {},
          moved_to_column_at: null,
          ai_hint: null,
          hint_sources: [],
          enriched_at: null,
        },
        column_history: [
          {
            from_column: 'backlog',
            to_column: 'in_progress',
            moved_by: null,
            moved_at: '2026-12-27T09:00:00.000Z',
          },
        ],
        agent_events: [
          {
            tool: 'ops_lease',
            agent_name: 'TestAgent',
            summary: null,
            metadata: null,
            created_at: '2026-12-27T09:00:00.000Z',
          },
        ],
        memory_summary: null,
        workspace_context: null,
        relevant_docs: null,
        attachments: null,
        subgraph: null,
      },
    },
    {
      tool: 'get_task_comments',
      args: { task_id: TASK_ID },
      mock: mockGetTaskComments,
      result: {
        success: true,
        items: [
          {
            item_id: 'i-1',
            kind: 'comment',
            author_id: null,
            author_name: 'Иван',
            author_type: 'human',
            body: 'Текст комментария',
            created_at: '2026-12-27T09:00:00.000Z',
            edited_at: null,
            payload: null,
          },
        ],
      },
    },
    {
      tool: 'add_relation',
      args: {
        task_id: TASK_ID,
        related_task_id: RELATED_TASK_ID,
        direction: 'blocks',
      },
      mock: mockAddRelation,
      result: {
        success: true,
        relation_id: 'rel-1',
        already_exists: false,
        affected_task: { id: RELATED_TASK_ID, is_blocked: true, version: 3 },
      },
    },
    {
      tool: 'remove_relation',
      args: {
        task_id: TASK_ID,
        related_task_id: RELATED_TASK_ID,
        direction: 'blocks',
      },
      mock: mockRemoveRelation,
      result: {
        success: true,
        relation_id: null,
        already_removed: true,
        affected_task: null,
      },
    },
    {
      tool: 'ops_lease',
      args: { runtime_id: RUNTIME_ID },
      mock: mockOpsLeaseCore,
      result: { job: null },
    },
    {
      tool: 'ops_heartbeat',
      args: { execution_id: EXECUTION_ID, runtime_id: RUNTIME_ID },
      mock: mockOpsHeartbeatCore,
      result: {
        execution_id: EXECUTION_ID,
        status: 'open',
        lease_expires_at: '2026-12-27T10:00:00.000Z',
        heartbeat_at: '2026-12-27T09:40:00.000Z',
      },
    },
    {
      tool: 'ops_terminal',
      args: {
        execution_id: EXECUTION_ID,
        runtime_id: RUNTIME_ID,
        task_id: TASK_ID,
        task_version: 3,
        outcome: 'review',
      },
      mock: mockOpsTerminalCore,
      result: {
        execution_id: EXECUTION_ID,
        task_id: TASK_ID,
        task_version: 4,
        outcome: 'review',
        task_status: 'review',
        execution_status: 'closed',
      },
    },
    {
      tool: 'ops_ack',
      args: {
        execution_id: EXECUTION_ID,
        runtime_id: RUNTIME_ID,
        receipt: 'rcpt_1',
      },
      mock: mockOpsAckCore,
      result: { execution_id: EXECUTION_ID, receipt: 'rcpt_1', acked: true },
    },
    {
      tool: 'ops_nack',
      args: {
        execution_id: EXECUTION_ID,
        runtime_id: RUNTIME_ID,
        receipt: 'rcpt_1',
        reason: 'transient_error',
      },
      mock: mockOpsNackCore,
      result: {
        execution_id: EXECUTION_ID,
        receipt: 'rcpt_1',
        nacked: true,
        requeued: true,
      },
    },
    {
      tool: 'attach_task_file',
      args: { task_id: 'task-1', filename: 'solution.md', content: '# Решение' },
      mock: mockAttachTaskFile,
      result: {
        success: true,
        attachment: {
          id: 'att-1',
          task_id: 'task-1',
          filename: 'solution.md',
          mime_type: 'text/markdown',
          size_bytes: 11,
          source: 'mcp',
          author_type: 'agent',
          created_at: '2026-12-28T00:00:00.000Z',
        },
      },
    },
    {
      tool: 'update_doc_section',
      args: {
        document_id: 'd-1',
        heading: 'Релизы',
        mode: 'append',
        content: '- факт',
        expected_checksum: 'a'.repeat(64),
      },
      mock: mockUpdateDocSection,
      result: {
        success: true,
        document_id: 'd-1',
        heading: 'Релизы',
        mode: 'append',
        changed: true,
        chars_added: 7,
        doc_bytes: 1024,
        section_chars: 120,
        checksum: 'b'.repeat(64),
        status: 'processing',
        created_document: false,
        warnings: [],
      },
    },
    {
      tool: 'search_docs',
      args: { query: 'регламент' },
      mock: mockSearchDocs,
      result: {
        success: true,
        total: 1,
        items: [
          {
            chunk_id: 'c-1',
            document_id: 'd-1',
            filename: 'guide.md',
            title: 'Гайд',
            section: 'Релиз',
            snippet: 'Как выпускать релизы',
            score: 0.4,
            source: 'fts',
          },
        ],
      },
    },
    {
      tool: 'get_doc',
      args: { document_id: 'd-1' },
      mock: mockGetDoc,
      result: {
        success: true,
        document: {
          id: 'd-1',
          filename: 'guide.md',
          title: 'Гайд',
          description: null,
          doc_type: 'runbook',
          tags: [],
          size_bytes: 1024,
          checksum: 'a'.repeat(64),
        },
        chunks: [
          {
            chunk_id: 'c-1',
            chunk_index: 0,
            section: 'Релиз',
            content: 'Как выпускать релизы',
          },
        ],
        total_chunks: 1,
        truncated: false,
        next_cursor: null,
      },
    },
    {
      tool: 'create_tasks',
      args: { tasks: [{ title: 'Задача' }] },
      mock: mockCreateTasks,
      result: {
        success: true,
        results: [
          {
            index: 0,
            temp_key: null,
            success: true,
            task: {
              task_id: 't-1',
              task_number: 41,
              full_id: 'ALP-41',
              title: 'Задача',
              column: 'backlog',
              created_at: '2026-12-13T10:00:00.000Z',
              version: 1,
              relation_created: false,
            },
          },
          { index: 1, temp_key: null, success: false, error: { code: 400, type: 'invalid_params', message: 'bad' } },
        ],
        created_count: 1,
        failed_count: 1,
      },
    },
    {
      tool: 'update_tasks',
      args: { updates: [{ task_id: TASK_ID, version: 7, title: 'Новое' }] },
      mock: mockUpdateTasks,
      result: {
        success: true,
        results: [
          {
            index: 0,
            success: true,
            task_id: TASK_ID,
            version: 8,
            updated_fields: ['title'],
            updated_at: '2026-12-13T10:00:00.000Z',
            task: {
              id: TASK_ID,
              full_id: 'ALP-41',
              title: 'Новое',
              column: 'backlog',
              version: 8,
              priority: 'medium',
              deadline: null,
              tags: [],
              complexity: 1,
              assigned_to: null,
              reviewer_id: null,
              is_inbox: false,
              is_blocked: false,
              needs_human: false,
              updated_at: '2026-12-13T10:00:00.000Z',
            },
          },
        ],
        updated_count: 1,
        failed_count: 0,
      },
    },
    {
      tool: 'get_subtasks',
      args: { task_id: TASK_ID },
      mock: mockGetSubtasks,
      result: { success: true, subtasks: [] },
    },
  ];

  it.each(remainingTools)(
    'схема $tool описывает реальный ответ',
    async ({ tool, args, mock, result }) => {
      mock.mockResolvedValue(result);
      const tools = await toolsList();
      const schema = tools.find((item) => item.name === tool)?.outputSchema;
      expect(schema, 'схема объявлена').toBeTruthy();

      const response = await POST(callToolStructured(tool, args));
      const payload = (await response.json()) as {
        result?: {
          structuredContent: unknown;
          content: unknown[];
          isError?: boolean;
        };
        error?: unknown;
      };

      expect(payload.error).toBeUndefined();
      expect(payload.result?.isError).toBeFalsy();
      expect(payload.result?.content).toEqual([]);
      expect(
        validateAgainst(schema, payload.result?.structuredContent),
      ).toEqual([]);
    },
  );

  it('схема get_subtasks описывает пакетный ответ с частичным успехом', async () => {
    mockGetSubtasks.mockResolvedValue({
      success: true,
      results: [
        { task_id: TASK_ID, success: true, subtasks: [] },
        {
          task_id: RELATED_TASK_ID,
          success: false,
          error: { code: 404, type: 'task_not_found', message: 'not found' },
        },
      ],
    });
    const response = await POST(
      callToolStructured('get_subtasks', { task_ids: [TASK_ID, RELATED_TASK_ID] }),
    );
    const payload = (await response.json()) as {
      result: { structuredContent: unknown };
    };
    const tools = await toolsList();
    const schema = tools.find((item) => item.name === 'get_subtasks')?.outputSchema;
    expect(validateAgainst(schema, payload.result.structuredContent)).toEqual([]);
  });
});

describe('MCP: ошибки инструмента', () => {
  it('бизнес-ошибка приходит результатом с isError и полями retryable/suggested_action/data', async () => {
    mockGetAgentStatus.mockRejectedValue(
      quotaExceeded('Quota exceeded', {
        used: 300,
        max: 300,
        remaining: 0,
        resets_at: '2026-12-11T00:00:00+00:00',
        kind: 'work',
      }),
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
    const text = payload.result?.content?.[0].text ?? '';
    const [firstLine, jsonLine] = text.split('\n');
    expect(firstLine).toBe('quota_exceeded: Quota exceeded');
    const details = JSON.parse(jsonLine) as {
      code: number;
      type: string;
      retryable: boolean;
      suggested_action: string;
      data: Record<string, unknown>;
    };
    expect(details).toMatchObject({
      code: 422,
      type: 'quota_exceeded',
      retryable: false,
      data: {
        used: 300,
        max: 300,
        remaining: 0,
        resets_at: '2026-12-11T00:00:00+00:00',
        kind: 'work',
      },
    });
    expect(details.suggested_action).toMatch(/resets_at/);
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
      error?: {
        message: string;
        data?: { type?: string; retryable?: boolean; suggested_action?: string };
      };
      result?: unknown;
    };

    expect(payload.result).toBeUndefined();
    expect(payload.error?.data).toMatchObject({
      type: 'unauthorized',
      retryable: false,
    });
    expect(payload.error?.data?.suggested_action).toMatch(/API key/i);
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
