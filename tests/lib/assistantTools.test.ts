import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryBoardAnalytics: vi.fn(),
  createReport: vi.fn(),
  saveReport: vi.fn(),
  listReports: vi.fn(),
  scheduleReport: vi.fn(),
  listReportSchedules: vi.fn(),
  cancelReportSchedule: vi.fn(),
  getTaskComments: vi.fn(),
  getSubtasks: vi.fn(),
  getTaskRelations: vi.fn(),
  searchWorkspace: vi.fn(),
  readTaskAttachment: vi.fn(),
  getSprints: vi.fn(),
  getActiveSprint: vi.fn(),
  getSprintReport: vi.fn(),
  suggestSprintScope: vi.fn(),
  listTaskTemplates: vi.fn(),
  createTaskTemplate: vi.fn(),
  applyTaskTemplate: vi.fn(),
  listRecurringTasks: vi.fn(),
  createRecurringTask: vi.fn(),
  cancelRecurringTask: vi.fn(),
  webSearchExecute: vi.fn(async () => ({
    ok: true,
    query: 'q',
    provider: 'mock',
    results: [{ title: 't', url: 'https://example.com', snippet: 's' }],
  })),
  webFetchExecute: vi.fn(async () => ({
    ok: true,
    url: 'https://example.com',
    status: 200,
    content_type: 'text/html',
    title: 't',
    text: 'body',
    truncated: false,
  })),
}));

vi.mock('../../supabase/functions/agent-runtime/webTools', () => ({
  createWebSearchTool: () => ({
    name: 'web_search',
    description: 'mock search',
    parameters: { type: 'object' },
    execute: mocks.webSearchExecute,
  }),
  createWebFetchTool: () => ({
    name: 'web_fetch',
    description: 'mock fetch',
    parameters: { type: 'object' },
    execute: mocks.webFetchExecute,
  }),
}));
vi.mock('../../lib/domain/agent/searchDocs', () => ({ searchDocs: vi.fn() }));
vi.mock('../../lib/domain/agent/getDoc', () => ({ getDoc: vi.fn() }));
vi.mock('../../lib/domain/agent/findTasks', () => ({ findTasks: vi.fn() }));
vi.mock('../../lib/domain/agent/getTaskContext', () => ({ getTaskContext: vi.fn() }));
vi.mock('../../lib/domain/agent/queryBoardAnalytics', () => ({ queryBoardAnalytics: mocks.queryBoardAnalytics }));
vi.mock('../../lib/domain/agent/createReport', () => ({ createReport: mocks.createReport }));
vi.mock('../../lib/domain/agent/saveReport', () => ({ saveReport: mocks.saveReport }));
vi.mock('../../lib/domain/agent/listReports', () => ({ listReports: mocks.listReports }));
vi.mock('../../lib/domain/agent/scheduleReport', () => ({ scheduleReport: mocks.scheduleReport }));
vi.mock('../../lib/domain/agent/listReportSchedules', () => ({ listReportSchedules: mocks.listReportSchedules }));
vi.mock('../../lib/domain/agent/cancelReportSchedule', () => ({ cancelReportSchedule: mocks.cancelReportSchedule }));
vi.mock('../../lib/domain/agent/getTaskComments', () => ({ getTaskComments: mocks.getTaskComments }));
vi.mock('../../lib/domain/agent/getSubtasks', () => ({ getSubtasks: mocks.getSubtasks }));
vi.mock('../../lib/domain/agent/getTaskRelations', () => ({ getTaskRelations: mocks.getTaskRelations }));
vi.mock('../../lib/domain/agent/searchWorkspace', () => ({ searchWorkspace: mocks.searchWorkspace }));
vi.mock('../../lib/domain/agent/readTaskAttachment', () => ({ readTaskAttachment: mocks.readTaskAttachment }));
vi.mock('../../lib/domain/agent/sprintTools', () => ({
  getSprints: mocks.getSprints,
  getActiveSprint: mocks.getActiveSprint,
  getSprintReport: mocks.getSprintReport,
  suggestSprintScope: mocks.suggestSprintScope,
}));
vi.mock('../../lib/domain/agent/taskTemplateTools', () => ({
  listTaskTemplates: mocks.listTaskTemplates,
  createTaskTemplate: mocks.createTaskTemplate,
  applyTaskTemplate: mocks.applyTaskTemplate,
}));
vi.mock('../../lib/domain/agent/recurringTaskTools', () => ({
  listRecurringTasks: mocks.listRecurringTasks,
  createRecurringTask: mocks.createRecurringTask,
  cancelRecurringTask: mocks.cancelRecurringTask,
}));

import { createAssistantToolRegistry } from '../../src/lib/server/assistant/tools';
import { DomainError } from '../../lib/shared/errors';
import { ASSISTANT_DEFAULTS } from '../../src/lib/server/assistant/policy';

function makeRegistry(overrides: Partial<Parameters<typeof createAssistantToolRegistry>[0]> = {}) {
  return createAssistantToolRegistry({
    workspaceId: 'ws-1',
    agentName: 'Onitask',
    role: 'member',
    policy: 'kb_only',
    webEnabled: true,
    filesEnabled: false,
    deadlineAt: Date.now() + 30_000,
    ...overrides,
  });
}

describe('assistant tool registry limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses raised tool limit and separate web sublimits', () => {
    expect(ASSISTANT_DEFAULTS.maxToolCalls).toBe(6);
    expect(ASSISTANT_DEFAULTS.maxWebSearchCalls).toBe(1);
    expect(ASSISTANT_DEFAULTS.maxWebFetchCalls).toBe(1);
  });

  it('dedups identical calls and enforces web_search/web_fetch sublimits', async () => {
    const registry = makeRegistry();
    const first = await registry.execute('web_search', { query: 'релизы' });
    const duplicate = await registry.execute('web_search', { query: 'релизы' });
    expect(duplicate).toBe(first);
    expect(mocks.webSearchExecute).toHaveBeenCalledTimes(1);

    const overLimitSearch = JSON.parse(await registry.execute('web_search', { query: 'другое' }));
    expect(overLimitSearch.ok).toBe(false);
    expect(overLimitSearch.error).toBe('web_limit');
    expect(mocks.webSearchExecute).toHaveBeenCalledTimes(1);

    const firstFetch = await registry.execute('web_fetch', { url: 'https://example.com/a' });
    const dupFetch = await registry.execute('web_fetch', { url: 'https://example.com/a' });
    expect(dupFetch).toBe(firstFetch);
    expect(mocks.webFetchExecute).toHaveBeenCalledTimes(1);
    const overLimitFetch = JSON.parse(await registry.execute('web_fetch', { url: 'https://example.com/b' }));
    expect(overLimitFetch.error).toBe('web_limit');
    expect(mocks.webFetchExecute).toHaveBeenCalledTimes(1);
  });

  it('exposes write tools only for edit/edit_delete and rejects them in read_only', async () => {
    const readOnly = makeRegistry({ policy: 'kb_and_board', webEnabled: false });
    expect(readOnly.definitions.map((tool) => tool.name)).not.toContain('create_task');
    const denied = JSON.parse(await readOnly.execute('create_task', { title: 'x' }));
    expect(denied.error).toBe('tool_not_allowed');

    const edit = makeRegistry({ policy: 'kb_and_board', accessMode: 'edit', webEnabled: false });
    const editNames = edit.definitions.map((tool) => tool.name);
    expect(editNames).toEqual(expect.arrayContaining(['create_task', 'update_task', 'add_comment']));
    expect(editNames).not.toContain('delete_task');

    const editDelete = makeRegistry({
      policy: 'kb_and_board',
      accessMode: 'edit_delete',
      webEnabled: false,
    });
    expect(editDelete.definitions.map((tool) => tool.name)).toContain('delete_task');
  });

  it('still rejects tools outside the allowlist', async () => {
    const registry = makeRegistry();
    const res = JSON.parse(await registry.execute('create_task', { title: 'x' }));
    expect(res.ok).toBe(false);
    expect(res.error).toBe('tool_not_allowed');
    const names = registry.definitions.map((tool) => tool.name);
    expect(names).toEqual(['search_docs', 'get_doc', 'web_search', 'web_fetch']);
    expect(names).not.toContain('get_tasks_by_column');
  });

  it('exposes query_board_analytics for kb_and_board and maps domain errors', async () => {
    const registry = makeRegistry({ policy: 'kb_and_board', accessMode: 'read_only', webEnabled: false });
    const names = registry.definitions.map((tool) => tool.name);
    expect(names).toContain('query_board_analytics');
    const definition = registry.definitions.find((tool) => tool.name === 'query_board_analytics');
    expect((definition?.parameters as any)?.required).toEqual(['metrics']);

    mocks.queryBoardAnalytics.mockResolvedValueOnce({
      success: true,
      workspace_id: 'ws-1',
      metrics: { wip: { value: 2, unit: 'tasks' } },
    });
    const ok = JSON.parse(await registry.execute('query_board_analytics', { metrics: ['wip'] }));
    expect(ok.ok).toBe(true);
    expect(ok.success).toBeUndefined();
    expect(ok.metrics.wip.value).toBe(2);
    expect(mocks.queryBoardAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'Onitask',
        metrics: ['wip'],
        key: expect.objectContaining({ workspaceId: 'ws-1' }),
      }),
    );

    mocks.queryBoardAnalytics.mockRejectedValueOnce(
      new DomainError(400, 'invalid_params', 'limit must be an integer'),
    );
    const invalid = JSON.parse(await registry.execute('query_board_analytics', { metrics: ['wip'], limit: 0 }));
    expect(invalid).toMatchObject({ ok: false, error: 'invalid_arguments', message: 'limit must be an integer' });

    mocks.queryBoardAnalytics.mockResolvedValueOnce({
      success: false,
      error: { code: 400, type: 'invalid_params', message: 'unknown metric' },
    });
    const failed = JSON.parse(await registry.execute('query_board_analytics', { metrics: ['nope'] }));
    expect(failed).toMatchObject({ ok: false, error: 'invalid_params', message: 'unknown metric' });
  });

  it('creates report files through create_report and gates xlsx/pdf by filesEnabled', async () => {
    const withFiles = makeRegistry({ policy: 'kb_and_board', accessMode: 'read_only', webEnabled: false, filesEnabled: true });
    expect(withFiles.definitions.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['create_report', 'save_report', 'list_reports']),
    );
    mocks.createReport.mockResolvedValueOnce({
      success: true,
      title: 'Недельный дайджест',
      format: 'xlsx',
      delivered_format: 'xlsx',
      markdown: 'Недельный дайджест: KPI',
      summary: { period: { from: '2026-12-26', to: '2027-01-02' }, kpis: [], tables: [], warnings: [] },
      file: {
        tool: 'create_xlsx',
        filename: 'report.xlsx',
        args: { filename: 'report.xlsx', sheets: [{ name: 'Сводка', rows: [['KPI', 3]] }] },
      },
    });
    const output = JSON.parse(
      await withFiles.execute('create_report', { template_id: 'weekly_digest', format: 'xlsx' }),
    );
    expect(output.ok).toBe(true);
    expect(output.file.filename).toBe('report.xlsx');
    expect(output.file.args).toBeUndefined();
    expect(output.markdown).toContain('Недельный дайджест');
    expect(withFiles.generatedFiles).toHaveLength(1);
    expect(withFiles.generatedFiles[0].filename).toBe('report.xlsx');
    expect(mocks.createReport).toHaveBeenCalledWith(
      expect.objectContaining({
        template_id: 'weekly_digest',
        include_file: true,
        actor_worker_id: null,
      }),
    );

    const noFiles = makeRegistry({ policy: 'kb_and_board', webEnabled: false, filesEnabled: false });
    const denied = JSON.parse(await noFiles.execute('create_report', { template_id: 'weekly_digest', format: 'pdf' }));
    expect(denied).toMatchObject({ ok: false, error: 'files_disabled' });
    expect(mocks.createReport).toHaveBeenCalledTimes(1);
  });

  it('saves and lists reports through domain tools and maps errors', async () => {
    const registry = makeRegistry({ policy: 'kb_and_board', accessMode: 'read_only', webEnabled: false });
    mocks.saveReport.mockResolvedValueOnce({ success: true, report: { id: 'r1', name: 'Отчёт', version: 1 } });
    const saved = JSON.parse(
      await registry.execute('save_report', { name: 'Отчёт', definition: { schema_version: 1 } }),
    );
    expect(saved).toEqual({ ok: true, report: { id: 'r1', name: 'Отчёт', version: 1 } });
    mocks.listReports.mockResolvedValueOnce({
      success: true,
      builtin_templates: [{ id: 'weekly_digest', name: 'Недельный дайджест', description: 'x' }],
      reports: [],
    });
    const listed = JSON.parse(await registry.execute('list_reports', {}));
    expect(listed.ok).toBe(true);
    expect(listed.builtin_templates).toHaveLength(1);
    mocks.saveReport.mockRejectedValueOnce(new DomainError(403, 'forbidden', 'Report can be changed only by its creator or an owner/admin.'));
    const forbidden = JSON.parse(await registry.execute('save_report', { name: 'Чужой', definition: {} }));
    expect(forbidden).toMatchObject({ ok: false, error: 'forbidden' });
  });
  it('schedules reports into the current chat by default and lists/cancels schedules', async () => {
    const registry = makeRegistry({
      policy: 'kb_and_board',
      webEnabled: false,
      chatId: 555,
      messageThreadId: 9,
      workerId: 'w1',
    });
    mocks.scheduleReport.mockResolvedValueOnce({
      success: true,
      schedule: { id: 's1', chat_id: 555, frequency: 'daily', time_of_day: '09:00', timezone: 'UTC' },
    });
    const scheduled = JSON.parse(
      await registry.execute('schedule_report', { report_id: 'r1', frequency: 'daily', time_of_day: '09:00' }),
    );
    expect(scheduled.ok).toBe(true);
    expect(scheduled.schedule.id).toBe('s1');
    expect(mocks.scheduleReport).toHaveBeenCalledWith(
      expect.objectContaining({
        report_id: 'r1',
        chat_id: 555,
        message_thread_id: 9,
        actor_worker_id: 'w1',
        frequency: 'daily',
        time_of_day: '09:00',
      }),
    );

    mocks.listReportSchedules.mockResolvedValueOnce({ success: true, schedules: [{ id: 's1' }] });
    const listed = JSON.parse(await registry.execute('list_report_schedules', {}));
    expect(listed).toEqual({ ok: true, schedules: [{ id: 's1' }] });
    expect(mocks.listReportSchedules).toHaveBeenCalledWith(
      expect.objectContaining({ actor_worker_id: 'w1' }),
    );

    mocks.cancelReportSchedule.mockResolvedValueOnce({ success: true, schedule_id: 's1', enabled: false });
    const cancelled = JSON.parse(await registry.execute('cancel_report_schedule', { schedule_id: 's1' }));
    expect(cancelled).toEqual({ ok: true, schedule_id: 's1', enabled: false });

    mocks.scheduleReport.mockRejectedValueOnce(new DomainError(403, 'forbidden', 'Only owner/admin'));
    const forbidden = JSON.parse(
      await registry.execute('schedule_report', { report_id: 'r2', frequency: 'daily', time_of_day: '09:00' }),
    );
    expect(forbidden).toMatchObject({ ok: false, error: 'forbidden' });
  });

  it('reads task comments, subtasks, relations, workspace search and attachments', async () => {
    const registry = makeRegistry({ policy: 'kb_and_board', accessMode: 'read_only', webEnabled: false });
    const names = registry.definitions.map((tool) => tool.name);
    for (const name of ['get_task_comments', 'get_subtasks', 'get_task_relations', 'search_workspace', 'read_task_attachment']) {
      expect(names).toContain(name);
    }

    mocks.getTaskComments.mockResolvedValueOnce({
      success: true,
      items: [
        {
          item_id: 'i1',
          kind: 'comment',
          author_name: 'Анна',
          author_type: 'human',
          body: 'x'.repeat(1300),
          created_at: '2027-01-01T10:00:00.000Z',
          edited_at: null,
          payload: { secret: true },
        },
        {
          item_id: 'i2',
          kind: 'status',
          author_name: 'Система',
          author_type: 'system',
          body: null,
          created_at: '2027-01-01T10:01:00.000Z',
          edited_at: null,
          payload: { from: 'backlog', to: 'in_progress' },
        },
      ],
    });
    const comments = JSON.parse(await registry.execute('get_task_comments', { task_id: 't1', limit: 100 }));
    expect(comments.ok).toBe(true);
    expect(comments.total).toBe(2);
    expect(comments.items[0].body).toHaveLength(1200);
    expect(comments.items[0].body.endsWith('…')).toBe(true);
    expect(comments.items[0].payload).toBeUndefined();
    expect(comments.items[1].payload).toEqual({ from: 'backlog', to: 'in_progress' });
    expect(mocks.getTaskComments).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: 't1', limit: 50 }),
    );

    mocks.getSubtasks.mockResolvedValueOnce({
      success: true,
      subtasks: [
        {
          id: 's1',
          full_id: 'ONIT-1',
          title: 'Подзадача',
          description: 'd'.repeat(900),
          column: 'backlog',
          assigned_to: null,
          reviewer_id: null,
          deadline: null,
          version: 1,
        },
      ],
    });
    const subtasks = JSON.parse(await registry.execute('get_subtasks', { task_id: 't1' }));
    expect(subtasks.ok).toBe(true);
    expect(subtasks.total).toBe(1);
    expect(subtasks.subtasks[0].description).toHaveLength(800);
    expect(subtasks.subtasks[0].full_id).toBe('ONIT-1');

    mocks.getTaskRelations.mockResolvedValueOnce({
      success: true,
      task: { id: 't1', full_id: 'ONIT-1', title: 'T', column: 'backlog', priority: null, assigned_to: null, is_blocked: true },
      blocked_by: [{ id: 'b1', full_id: 'ONIT-2', title: 'B', column: 'in_progress', priority: null, assigned_to: null, is_blocked: false }],
      blocks: [],
      graph: null,
      critical_path: null,
      warnings: [],
    });
    const relations = JSON.parse(await registry.execute('get_task_relations', { task_id: 't1', max_depth: 2 }));
    expect(relations.ok).toBe(true);
    expect(relations.blocked_by[0].id).toBe('b1');
    expect(relations.graph).toBeNull();
    expect(mocks.getTaskRelations).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: 't1', max_depth: 2 }),
    );

    mocks.searchWorkspace.mockResolvedValueOnce({
      success: true,
      items: [{ entity: 'task', id: 't1', title: 'T', snippet: 's'.repeat(400), score: 1 }],
      counts_by_entity: { task: 1 },
      truncated: false,
      warnings: ['semantic_unavailable'],
    });
    const search = JSON.parse(
      await registry.execute('search_workspace', { query: 'релиз', entities: ['tasks'], filters: { columns: ['backlog'] } }),
    );
    expect(search.ok).toBe(true);
    expect(search.total).toBe(1);
    expect(search.items[0].snippet).toHaveLength(300);
    expect(search.counts_by_entity).toEqual({ task: 1 });
    expect(search.warnings).toEqual(['semantic_unavailable']);
    expect(mocks.searchWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'релиз', entities: ['tasks'], filters: { columns: ['backlog'] } }),
    );

    mocks.readTaskAttachment.mockResolvedValueOnce({
      success: true,
      filename: 'notes.txt',
      mime_type: 'text/plain',
      size_bytes: 5,
      extraction: 'text',
      text: 'hello',
      truncated: false,
      warnings: ['untrusted_content'],
      notice: 'недоверенные данные',
    });
    const attachment = JSON.parse(
      await registry.execute('read_task_attachment', { attachment_id: 'a1' }),
    );
    expect(attachment.ok).toBe(true);
    expect(attachment.text).toBe('hello');
    expect(attachment.notice).toBe('недоверенные данные');
    expect(mocks.readTaskAttachment).toHaveBeenLastCalledWith(
      expect.objectContaining({ attachment_id: 'a1', max_chars: 4000 }),
    );
    mocks.readTaskAttachment.mockResolvedValueOnce({
      success: true,
      filename: 'big.txt',
      mime_type: 'text/plain',
      size_bytes: 5,
      extraction: 'text',
      text: 'hello',
      truncated: false,
      warnings: [],
      notice: '',
    });
    await registry.execute('read_task_attachment', { attachment_id: 'a2', max_chars: 12000 });
    expect(mocks.readTaskAttachment).toHaveBeenLastCalledWith(
      expect.objectContaining({ attachment_id: 'a2', max_chars: 5000 }),
    );

    mocks.getTaskRelations.mockRejectedValueOnce(new DomainError(404, 'task_not_found', 'Task not found.'));
    const missing = JSON.parse(await registry.execute('get_task_relations', { task_id: 'nope' }));
    expect(missing).toMatchObject({ ok: false, error: 'task_not_found' });
  });
  it('exposes read-only sprint tools and maps their results', async () => {
    const registry = makeRegistry({ policy: 'kb_and_board', accessMode: 'read_only', webEnabled: false });
    const names = registry.definitions.map((tool) => tool.name);
    for (const name of ['get_sprints', 'get_active_sprint', 'get_sprint_report', 'suggest_sprint_scope']) {
      expect(names).toContain(name);
    }
    mocks.getSprints.mockResolvedValueOnce({
      success: true,
      total: 1,
      sprints: [{ id: 'sp-1', name: 'Sprint 1', status: 'active' }],
    });
    const sprints = JSON.parse(await registry.execute('get_sprints', { status: 'active', limit: 5 }));
    expect(sprints).toEqual({ ok: true, total: 1, sprints: [{ id: 'sp-1', name: 'Sprint 1', status: 'active' }] });
    expect(mocks.getSprints).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'active', limit: 5 }),
    );
    mocks.getActiveSprint.mockResolvedValueOnce({ success: true, sprint: { id: 'sp-1' }, message: null });
    const active = JSON.parse(await registry.execute('get_active_sprint', {}));
    expect(active).toEqual({ ok: true, sprint: { id: 'sp-1' }, message: null });
    mocks.getSprintReport.mockResolvedValueOnce({
      success: true,
      sprint: { id: 'sp-1', progress_percent: 50 },
      period: { type: 'custom' },
      metrics: { sprint_progress: { value: 50, unit: 'percent' } },
      warnings: [],
      generated_at: '2027-01-01T00:00:00.000Z',
    });
    const report = JSON.parse(await registry.execute('get_sprint_report', { sprint_id: 'sp-1' }));
    expect(report.ok).toBe(true);
    expect(report.metrics.sprint_progress.value).toBe(50);
    expect(mocks.getSprintReport).toHaveBeenCalledWith(expect.objectContaining({ sprint_id: 'sp-1' }));
    mocks.suggestSprintScope.mockResolvedValueOnce({
      success: true,
      sprint: { id: 'sp-1' },
      selected: [{ id: 't1', score: 10 }],
      excluded: [],
      totals: { capacity: 10 },
      formula: 'score',
      warnings: [],
    });
    const suggestion = JSON.parse(
      await registry.execute('suggest_sprint_scope', { sprint_id: 'sp-1', include_blocked: false }),
    );
    expect(suggestion.ok).toBe(true);
    expect(suggestion.selected[0].id).toBe('t1');
    expect(mocks.suggestSprintScope).toHaveBeenCalledWith(
      expect.objectContaining({ sprint_id: 'sp-1', include_blocked: false }),
    );
  });
  it('exposes template and recurring tools by role/access mode and maps results', async () => {
    const adminRegistry = makeRegistry({ policy: 'kb_and_board', accessMode: 'read_only', webEnabled: false, role: 'owner' });
    const adminNames = adminRegistry.definitions.map((tool) => tool.name);
    expect(adminNames).toEqual(
      expect.arrayContaining(['list_task_templates', 'list_recurring_tasks', 'create_task_template', 'create_recurring_task', 'cancel_recurring_task']),
    );
    expect(adminNames).not.toContain('apply_task_template');
    const memberEdit = makeRegistry({ policy: 'kb_and_board', accessMode: 'edit', webEnabled: false, role: 'member', workerId: 'w1' });
    const memberNames = memberEdit.definitions.map((tool) => tool.name);
    expect(memberNames).toContain('apply_task_template');
    expect(memberNames).toContain('list_task_templates');
    expect(memberNames).not.toContain('create_task_template');

    mocks.listTaskTemplates.mockResolvedValueOnce({ success: true, total: 1, templates: [{ id: 'tpl1', name: 'Bug' }] });
    const listed = JSON.parse(await adminRegistry.execute('list_task_templates', {}));
    expect(listed).toEqual({ ok: true, total: 1, templates: [{ id: 'tpl1', name: 'Bug' }] });
    mocks.createTaskTemplate.mockResolvedValueOnce({ success: true, template: { id: 'tpl1', name: 'Bug' }, updated: false });
    const created = JSON.parse(
      await adminRegistry.execute('create_task_template', { name: 'Bug', title: 'Баг' }),
    );
    expect(created).toEqual({ ok: true, template: { id: 'tpl1', name: 'Bug' }, updated: false });
    mocks.applyTaskTemplate.mockResolvedValueOnce({
      success: true,
      template_id: 'tpl1',
      task: { id: 'task-1', full_id: 'ONIT-1' },
      subtasks: [{ id: 'sub-1' }],
    });
    const applied = JSON.parse(
      await memberEdit.execute('apply_task_template', { template_id: 'tpl1' }),
    );
    expect(applied.ok).toBe(true);
    expect(applied.task.id).toBe('task-1');
    expect(mocks.applyTaskTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ template_id: 'tpl1', actor_worker_id: 'w1' }),
    );
    mocks.listRecurringTasks.mockResolvedValueOnce({ success: true, recurring_tasks: [{ id: 'r1' }] });
    const recurring = JSON.parse(await adminRegistry.execute('list_recurring_tasks', {}));
    expect(recurring).toEqual({ ok: true, recurring_tasks: [{ id: 'r1' }] });
    mocks.createRecurringTask.mockResolvedValueOnce({ success: true, recurring: { id: 'r1', enabled: true } });
    const recCreated = JSON.parse(
      await adminRegistry.execute('create_recurring_task', { template_id: 'tpl1', frequency: 'daily', time_of_day: '09:00' }),
    );
    expect(recCreated.ok).toBe(true);
    expect(recCreated.recurring.id).toBe('r1');
    mocks.cancelRecurringTask.mockResolvedValueOnce({ success: true, recurring_id: 'r1', enabled: false });
    const cancelled = JSON.parse(await adminRegistry.execute('cancel_recurring_task', { recurring_id: 'r1' }));
    expect(cancelled).toEqual({ ok: true, recurring_id: 'r1', enabled: false });
  });
});
