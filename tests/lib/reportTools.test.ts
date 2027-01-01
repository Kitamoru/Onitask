import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  supabase: null as any,
  loadAnalytics: vi.fn(),
}));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});
vi.mock('../../src/lib/server/reporting/loadBoardAnalytics', () => ({
  loadBoardAnalytics: mocks.loadAnalytics,
}));

import { createReport } from '../../lib/domain/agent/createReport';
import { saveReport } from '../../lib/domain/agent/saveReport';
import { listReports } from '../../lib/domain/agent/listReports';
import { DomainError } from '../../lib/shared/errors';
import type { BoardAnalyticsResult } from '../../src/lib/server/reporting/loadBoardAnalytics';
import { BUILTIN_REPORT_TEMPLATES } from '../../src/lib/server/reporting/templates';
import { generateAssistantFile } from '../../src/lib/server/assistant/files';

interface ReportRow {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  definition: any;
  visibility: string;
  is_archived: boolean;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

function createFakeSupabase(initial: Partial<ReportRow>[] = []) {
  let seq = initial.length;
  const rows: ReportRow[] = initial.map((row, index) => ({
    id: row.id ?? 'rep-' + (index + 1),
    workspace_id: row.workspace_id ?? 'ws-1',
    name: row.name ?? 'Report ' + (index + 1),
    description: row.description ?? null,
    definition: row.definition ?? { schema_version: 1, sections: [{ type: 'kpi_row', metrics: ['wip'] }] },
    visibility: row.visibility ?? 'workspace',
    is_archived: row.is_archived ?? false,
    created_by: row.created_by ?? 'w1',
    updated_by: row.updated_by ?? null,
    created_at: row.created_at ?? '2027-01-01T00:00:00.000Z',
    updated_at: row.updated_at ?? '2027-01-01T00:00:00.000Z',
    version: row.version ?? 1,
  }));

  function builder() {
    const state = {
      type: null as 'select' | 'insert' | 'update' | null,
      payload: null as Record<string, unknown> | null,
      filters: [] as Array<[string, unknown]>,
      single: null as 'maybe' | 'single' | null,
      limitN: null as number | null,
      orderDesc: false,
    };
    const execute = () => {
      const filtered = () =>
        rows.filter((row) => state.filters.every(([key, value]) => (row as any)[key] === value));
      if (state.type === 'insert') {
        const payload = state.payload ?? {};
        if (
          rows.some(
            (row) =>
              !row.is_archived &&
              row.workspace_id === payload.workspace_id &&
              row.name.toLowerCase() === String(payload.name).toLowerCase(),
          )
        ) {
          return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        seq += 1;
        const created: ReportRow = {
          id: 'rep-' + seq,
          workspace_id: String(payload.workspace_id),
          name: String(payload.name),
          description: (payload.description as string | null) ?? null,
          definition: payload.definition,
          visibility: String(payload.visibility ?? 'workspace'),
          is_archived: false,
          created_by: (payload.created_by as string | null) ?? null,
          updated_by: (payload.updated_by as string | null) ?? null,
          created_at: '2027-01-01T00:00:00.000Z',
          updated_at: '2027-01-01T00:00:00.000Z',
          version: 1,
        };
        rows.push(created);
        return { data: state.single ? { ...created } : [{ ...created }], error: null };
      }
      if (state.type === 'update') {
        const targets = filtered();
        for (const target of targets) {
          Object.assign(target, state.payload ?? {}, { updated_at: '2027-01-02T00:00:00.000Z' });
        }
        const data = targets.map((row) => ({ ...row }));
        return { data: state.single ? data[0] ?? null : data, error: null };
      }
      let out = filtered().map((row) => ({ ...row }));
      if (state.orderDesc) {
        out = out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      }
      if (state.limitN !== null) out = out.slice(0, state.limitN);
      if (state.single === 'maybe') return { data: out[0] ?? null, error: null };
      if (state.single === 'single') {
        return out.length ? { data: out[0], error: null } : { data: null, error: { message: 'no rows' } };
      }
      return { data: out, error: null };
    };
    const api: any = {
      select() {
        if (!state.type) state.type = 'select';
        return api;
      },
      insert(payload: Record<string, unknown>) {
        state.type = 'insert';
        state.payload = payload;
        return api;
      },
      update(payload: Record<string, unknown>) {
        state.type = 'update';
        state.payload = payload;
        return api;
      },
      eq(key: string, value: unknown) {
        state.filters.push([key, value]);
        return api;
      },
      order(_column: string, options?: { ascending?: boolean }) {
        state.orderDesc = options?.ascending === false;
        return api;
      },
      limit(n: number) {
        state.limitN = n;
        return api;
      },
      maybeSingle() {
        state.single = 'maybe';
        return api;
      },
      single() {
        state.single = 'single';
        return api;
      },
      then(onFulfilled: any, onRejected: any) {
        try {
          return Promise.resolve(execute()).then(onFulfilled, onRejected);
        } catch (error) {
          return Promise.reject(error).then(onFulfilled, onRejected);
        }
      },
    };
    return api;
  }

  return {
    rows,
    from(table: string) {
      if (table !== 'report_definitions') throw new Error('unexpected table ' + table);
      return builder();
    },
  };
}

const KEY_MEMBER = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: 'w1',
  keyOwnerRole: 'member',
};
const KEY_OTHER = { ...KEY_MEMBER, keyOwnerWorkerId: 'w2' };
const KEY_ADMIN = { ...KEY_MEMBER, keyOwnerWorkerId: 'w3', keyOwnerRole: 'admin' };
const KEY_ASSISTANT = { ...KEY_MEMBER, keyOwnerWorkerId: null, keyOwnerRole: 'member' };

const PERIOD = {
  type: 'last_7_days' as const,
  from: '2026-12-26T00:00:00.000Z',
  to: '2027-01-02T00:00:00.000Z',
  label: 'Последние 7 дней (UTC)',
  sprint_id: null,
};
const PREVIOUS = {
  type: 'custom' as const,
  from: '2026-12-19T00:00:00.000Z',
  to: '2026-12-26T00:00:00.000Z',
  label: 'Предыдущий период (UTC)',
  sprint_id: null,
};

function makeAnalytics(): BoardAnalyticsResult {
  return {
    workspace_id: 'ws-1',
    generated_at: '2027-01-01T00:00:00.000Z',
    timezone: 'UTC',
    data_as_of: '2027-01-01T00:00:00.000Z',
    period: PERIOD,
    comparison_period: PREVIOUS,
    metrics: {
      wip: { value: 3, unit: 'tasks' },
      in_review: { value: 1, unit: 'tasks' },
      backlog: { value: 2, unit: 'tasks' },
      overdue: {
        value: 2,
        unit: 'tasks',
        details: {
          items: [
            {
              id: 't1',
              full_id: 'ONIT-1',
              title: 'Просрочена',
              column: 'in_progress',
              priority: 'high',
              assignee: 'Анна',
              deadline: '2026-12-30T00:00:00.000Z',
              days_overdue: 2,
            },
          ],
        },
      },
      blocked: {
        value: 1,
        unit: 'tasks',
        details: {
          items: [
            {
              id: 't2',
              full_id: 'ONIT-2',
              title: 'Блокер',
              column: 'backlog',
              priority: 'medium',
              assignee: null,
              reason: 'is_blocked',
            },
          ],
        },
      },
      unassigned: { value: 1, unit: 'tasks', details: { items: [] } },
      stale: { value: 0, unit: 'tasks', details: { items: [] } },
      wip_aging: { value: 0, unit: 'tasks', details: { items: [] } },
      throughput_tasks: { value: 4, unit: 'tasks' },
      throughput_sp: { value: 9, unit: 'sp' },
      cycle_time: { value: 24, unit: 'hours', details: { avg_hours: 24, median_hours: 24, tasks_with_cycle: 1, tasks_completed: 4 } },
      lead_time: { value: 48, unit: 'hours', details: { avg_hours: 48, median_hours: 48, tasks_with_value: 1, tasks_completed: 4 } },
      rework: { value: 0.25, unit: 'ratio', details: { rework_count: 1, completed_tasks: 4 } },
      sprint_progress: { value: 50, unit: 'percent', details: { sprint_id: 'sp-1', planned_sp: 10, done_sp: 5 } },
      sprint_forecast: { value: 6, unit: 'sp', details: {} },
      worker_load: {
        value: 1,
        unit: 'workers',
        details: {
          rows: [
            {
              worker_id: 'w1',
              display_name: 'Анна',
              type: 'human',
              active_tasks: 1,
              cognitive_load: 2,
              sp_per_day: 1,
              assigned_sp: 3,
              forecast_sp: 2,
              gap: 1,
              rework_rate: 0.25,
              completed_tasks: 1,
            },
          ],
        },
      },
      backlog_health: { value: 2, unit: 'tasks', details: {} },
      distribution: {
        value: 2,
        unit: 'groups',
        details: {
          by: 'column',
          rows: [
            { key: 'backlog', label: 'backlog', total: 2, done: 0, wip: 0, in_review: 0, backlog: 2, overdue: 0, blocked: 0, unassigned: 0, stale: 0 },
            { key: 'done', label: 'done', total: 4, done: 4, wip: 0, in_review: 0, backlog: 0, overdue: 0, blocked: 0, unassigned: 0, stale: 0 },
          ],
        },
      },
    },
    comparison: {
      period: PREVIOUS,
      metrics: { throughput_tasks: 3, throughput_sp: 7, cycle_time: 20, lead_time: 40, rework: 0.2, sprint_progress: 40 },
    },
    groups: null,
    warnings: [],
    definitions: {},
  };
}

const MINIMAL_DEFINITION = { schema_version: 1, sections: [{ type: 'kpi_row', metrics: ['wip'] }] };

beforeEach(() => {
  mocks.supabase = createFakeSupabase();
  mocks.loadAnalytics.mockReset();
  mocks.loadAnalytics.mockResolvedValue(makeAnalytics());
});

describe('save_report', () => {
  it('creates a report with defaults and upserts by case-insensitive name', async () => {
    const created = await saveReport({
      key: KEY_MEMBER,
      name: '  Мой отчёт ',
      definition: MINIMAL_DEFINITION,
    });
    expect(created.success).toBe(true);
    if (!created.success) return;
    expect(created.report).toMatchObject({
      name: 'Мой отчёт',
      visibility: 'workspace',
      version: 1,
      created_by: 'w1',
      updated: false,
    });
    expect(mocks.supabase.rows).toHaveLength(1);
    expect(mocks.supabase.rows[0].definition).toEqual({
      schema_version: 1,
      sections: [{ type: 'kpi_row', metrics: ['wip'] }],
    });

    const updated = await saveReport({
      key: KEY_MEMBER,
      name: 'мой отчёт',
      description: '  Описание ',
      definition: { ...MINIMAL_DEFINITION, title: 'Обновлён' },
      visibility: 'private',
    });
    expect(updated.success).toBe(true);
    if (!updated.success) return;
    expect(updated.report).toMatchObject({
      id: created.report.id,
      name: 'мой отчёт',
      description: 'Описание',
      visibility: 'private',
      version: 2,
      updated: true,
    });
    expect(mocks.supabase.rows).toHaveLength(1);
    expect(mocks.supabase.rows[0].updated_by).toBe('w1');
  });

  it('forbids changing another member report but lets admin update it', async () => {
    await saveReport({ key: KEY_MEMBER, name: 'Чужой', definition: MINIMAL_DEFINITION });
    await expect(
      saveReport({ key: KEY_OTHER, name: 'Чужой', definition: MINIMAL_DEFINITION }),
    ).rejects.toMatchObject({ type: 'forbidden', code: 403 });
    const admin = await saveReport({ key: KEY_ADMIN, name: 'Чужой', definition: MINIMAL_DEFINITION });
    expect(admin.success).toBe(true);
    if (admin.success) expect(admin.report.version).toBe(2);
  });

  it('uses actor_worker_id for assistant saves and validates arguments', async () => {
    const saved = await saveReport({
      key: KEY_ASSISTANT,
      actor_worker_id: 'w9',
      name: 'Личный',
      definition: MINIMAL_DEFINITION,
      visibility: 'private',
    });
    expect(saved.success).toBe(true);
    if (saved.success) expect(saved.report.created_by).toBe('w9');

    await expect(saveReport({ key: KEY_MEMBER, name: '', definition: MINIMAL_DEFINITION })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(saveReport({ key: KEY_MEMBER, name: 'x', definition: { bad: true } })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      saveReport({ key: KEY_MEMBER, name: 'x', definition: MINIMAL_DEFINITION, visibility: 'public' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      saveReport({ key: KEY_MEMBER, name: 'x', description: 'd'.repeat(501), definition: MINIMAL_DEFINITION }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('enforces the 100 active reports limit', async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: 'r' + i, name: 'Отчёт ' + i }));
    mocks.supabase = createFakeSupabase(many);
    await expect(
      saveReport({ key: KEY_MEMBER, name: 'Новый', definition: MINIMAL_DEFINITION }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    expect(mocks.supabase.rows).toHaveLength(100);
  });
});

describe('list_reports', () => {
  it('returns built-in templates and filters private/archived/other-workspace reports', async () => {
    mocks.supabase = createFakeSupabase([
      { id: 'r1', name: 'Общий', visibility: 'workspace', created_by: 'w2' },
      { id: 'r2', name: 'Приватный', visibility: 'private', created_by: 'w2' },
      { id: 'r3', name: 'Архив', visibility: 'workspace', is_archived: true },
      { id: 'r4', name: 'Чужая доска', visibility: 'workspace', workspace_id: 'ws-2' },
    ]);
    const member = await listReports({ key: KEY_MEMBER });
    expect(member.success).toBe(true);
    if (member.success) {
      expect(member.builtin_templates).toHaveLength(BUILTIN_REPORT_TEMPLATES.length);
      expect(member.reports.map((report) => report.id)).toEqual(['r1']);
    }
    const admin = await listReports({ key: KEY_ADMIN });
    if (admin.success) {
      expect(admin.reports.map((report) => report.id).sort()).toEqual(['r1', 'r2']);
    }
    const creator = await listReports({ key: { ...KEY_MEMBER, keyOwnerWorkerId: 'w2' } });
    if (creator.success) {
      expect(creator.reports.map((report) => report.id).sort()).toEqual(['r1', 'r2']);
    }
  });
});

describe('create_report', () => {
  it('builds a chat report from a built-in template and passes analytics arguments', async () => {
    const res = await createReport({ key: KEY_MEMBER, template_id: 'weekly_digest' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.title).toBe('Недельный дайджест');
    expect(res.format).toBe('xlsx');
    expect(res.delivered_format).toBe('chat');
    expect(res.file).toBeNull();
    expect(res.summary.warnings).toContain('file_format_only_in_assistant');
    expect(res.markdown).toContain('Недельный дайджест');
    expect(res.markdown).toContain('- В работе: 3');
    expect(res.markdown).toContain('Загрузка команды');
    expect(res.summary.tables.map((table) => table.title)).toEqual([
      'Загрузка команды',
      'Просроченные задачи',
    ]);
    expect(mocks.loadAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        metrics: ['wip', 'in_review', 'overdue', 'blocked', 'throughput_tasks', 'rework', 'worker_load'],
        compare: 'previous_period',
        group_by: null,
        limit: 30,
      }),
    );
    const call = mocks.loadAnalytics.mock.calls[0][0];
    expect(call.period).toMatchObject({ type: 'last_7_days' });
  });

  it('builds xlsx and pdf file plans for the assistant (include_file=true)', async () => {
    const xlsxRes = await createReport({
      key: KEY_MEMBER,
      template_id: 'workload',
      include_file: true,
    });
    expect(xlsxRes.success).toBe(true);
    if (!xlsxRes.success) return;
    expect(xlsxRes.delivered_format).toBe('xlsx');
    expect(xlsxRes.file?.tool).toBe('create_xlsx');
    expect(xlsxRes.file?.filename).toMatch(/\.xlsx$/);
    expect(xlsxRes.summary.warnings).not.toContain('file_format_only_in_assistant');
    const xlsxFile = await generateAssistantFile(xlsxRes.file!.tool, xlsxRes.file!.args);
    expect(xlsxFile.ok).toBe(true);

    mocks.supabase = createFakeSupabase();
    const pdfRes = await createReport({
      key: KEY_MEMBER,
      template_id: 'overdue_blockers',
      include_file: true,
    });
    expect(pdfRes.success).toBe(true);
    if (!pdfRes.success) return;
    expect(pdfRes.delivered_format).toBe('pdf');
    expect(pdfRes.file?.tool).toBe('create_pdf');
    expect(pdfRes.file?.filename).toMatch(/\.pdf$/);
    const pdfFile = await generateAssistantFile(pdfRes.file!.tool, pdfRes.file!.args);
    expect(pdfFile.ok).toBe(true);
  });

  it('supports inline definition, title/format overrides and chat format', async () => {
    const res = await createReport({
      key: KEY_MEMBER,
      definition: {
        schema_version: 1,
        title: 'Из definition',
        sections: [
          { type: 'kpi_row', metrics: ['wip', 'overdue'] },
          { type: 'table', title: 'Просрочки', dataset: 'overdue_tasks', columns: ['full_id', 'days_overdue'], limit: 5 },
        ],
      },
      title: 'Свой заголовок',
      format: 'chat',
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.title).toBe('Свой заголовок');
    expect(res.format).toBe('chat');
    expect(res.delivered_format).toBe('chat');
    expect(res.file).toBeNull();
    expect(res.summary.warnings).not.toContain('file_format_only_in_assistant');
    expect(res.markdown).toContain('Свой заголовок');
    expect(res.markdown).toContain('ID: ONIT-1');
    expect(mocks.loadAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({ metrics: ['wip', 'overdue'], limit: 20, compare: null }),
    );
  });

  it('saves the definition with save_as and attributes it to the actor', async () => {
    const res = await createReport({
      key: KEY_ASSISTANT,
      actor_worker_id: 'w1',
      template_id: 'executive_summary',
      save_as: { name: 'Сводка для директора', visibility: 'private' },
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.saved_report).toMatchObject({
      name: 'Сводка для директора',
      visibility: 'private',
      created_by: 'w1',
      updated: false,
    });
    expect(mocks.supabase.rows).toHaveLength(1);
    expect(mocks.supabase.rows[0].definition.sections).toHaveLength(2);
    expect(res.markdown).toContain('Кратко для стейкхолдера');
  });

  it('resolves saved reports by report_id with visibility checks', async () => {
    mocks.supabase = createFakeSupabase([
      { id: 'r1', name: 'Общий отчёт', visibility: 'workspace', created_by: 'w2', definition: MINIMAL_DEFINITION },
      { id: 'r2', name: 'Приватный отчёт', visibility: 'private', created_by: 'w2', definition: MINIMAL_DEFINITION },
      { id: 'r3', name: 'Архивный', visibility: 'workspace', is_archived: true, definition: MINIMAL_DEFINITION },
    ]);
    const shared = await createReport({ key: KEY_MEMBER, report_id: 'r1' });
    expect(shared.success).toBe(true);
    if (shared.success) {
      expect(shared.title).toBe('Общий отчёт');
      expect(shared.markdown).toContain('В работе: 3');
    }
    await expect(createReport({ key: KEY_MEMBER, report_id: 'r2' })).rejects.toMatchObject({
      type: 'forbidden',
      code: 403,
    });
    const adminPrivate = await createReport({ key: KEY_ADMIN, report_id: 'r2' });
    expect(adminPrivate.success).toBe(true);
    const creatorPrivate = await createReport({ key: { ...KEY_MEMBER, keyOwnerWorkerId: 'w2' }, report_id: 'r2' });
    expect(creatorPrivate.success).toBe(true);
    await expect(createReport({ key: KEY_MEMBER, report_id: 'r3' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(createReport({ key: KEY_MEMBER, report_id: 'missing' })).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('rejects invalid argument combinations before computing analytics', async () => {
    await expect(createReport({ key: KEY_MEMBER })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, template_id: 'workload', report_id: 'r1' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, template_id: 'unknown' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, definition: { bad: true } }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, template_id: 'workload', format: 'pptx' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, template_id: 'workload', title: '' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, template_id: 'workload', save_as: { name: '' } }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      createReport({ key: KEY_MEMBER, template_id: 'workload', save_as: { name: 'x', extra: 1 } }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    expect(mocks.loadAnalytics).not.toHaveBeenCalled();
  });

  it('rethrows domain errors from analytics', async () => {
    const { invalidParams } = await import('../../lib/shared/errors');
    mocks.loadAnalytics.mockRejectedValueOnce(invalidParams('period: no active sprint.'));
    const error = await createReport({ key: KEY_MEMBER, template_id: 'sprint_summary' }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ type: 'invalid_params', message: 'period: no active sprint.' });
  });
});
