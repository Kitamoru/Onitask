// ONIT-91: PATCH /api/tasks/[id] — строгий CAS по version (INV-09).
//
// Тест вызывает реальный route handler и проверяет:
//   - несовпадение expected_version → 409 version_conflict БЕЗ записи;
//   - гонка между SELECT и UPDATE (0 rows по CAS-фильтру) → 409 БЕЗ записи;
//   - успешный UPDATE ограничен фильтром version = expected;
//   - legacy-клиент без expected_version всё равно защищён CAS по версии из SELECT.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
  getTaskWritePermission: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@core/taskEnrichment', () => ({ enrichTaskRow: vi.fn((row: unknown) => row) }));

import { PATCH } from '@/app/api/tasks/[id]/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
  getTaskWritePermission,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const TASK_ID = 'task-1';

type TaskRow = {
  id: string;
  workspace_id: string;
  column: string;
  version: number;
  created_by: string | null;
  assigned_to: string | null;
  reviewer_id: string | null;
  metadata: Record<string, unknown>;
  parent_task_id: string | null;
  title?: string;
};

type UpdateError = { code?: string; message?: string; details?: string } | null;
type UpdateResult = { data: Record<string, unknown> | null; error: UpdateError };

const baseTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: TASK_ID,
  workspace_id: 'ws-1',
  column: 'in_progress',
  version: 5,
  created_by: 'worker-me',
  assigned_to: 'worker-me',
  reviewer_id: null,
  metadata: {},
  parent_task_id: null,
  title: 'Original',
  ...over,
});

type RecordedUpdate = {
  payload: Record<string, unknown>;
  filters: Array<[string, unknown]>;
};

function buildSupabase(opts: {
  task: TaskRow;
  updateResult?: UpdateResult;
  freshTask?: { version?: number } | null;
}) {
  const updates: RecordedUpdate[] = [];
  const enrichmentUpsert = vi.fn(async () => ({ error: null }));
  const channelSend = vi.fn(async () => undefined);
  let taskReads = 0;

  const client = {
    from(table: string) {
      if (table === 'workspace_settings') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          }),
        };
      }
      if (table === 'task_enrichments') {
        return { upsert: enrichmentUpsert };
      }
      if (table === 'task_column_history') {
        const chain: Record<string, unknown> = {};
        chain.update = () => chain;
        chain.eq = () => chain;
        chain.is = () => chain;
        chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null });
        return { update: () => chain };
      }
      if (table === 'tasks') {
        return {
          select: () => {
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.maybeSingle = async () => {
              taskReads += 1;
              if (taskReads === 1) return { data: opts.task, error: null };
              return {
                data: opts.freshTask === undefined ? opts.task : opts.freshTask,
                error: null,
              };
            };
            chain.single = async () => ({ data: opts.task, error: null });
            chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null });
            return chain;
          },
          update: (payload: Record<string, unknown>) => {
            const recorded: RecordedUpdate = { payload, filters: [] };
            updates.push(recorded);
            const chain: Record<string, unknown> = {};
            chain.eq = (column: string, value: unknown) => {
              recorded.filters.push([column, value]);
              return chain;
            };
            chain.select = () => ({
              single: async () => {
                if (opts.updateResult) return opts.updateResult;
                return {
                  data: { ...opts.task, ...payload, version: opts.task.version + 1 },
                  error: null,
                };
              },
            });
            chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null });
            return chain;
          },
        };
      }
      throw new Error('unexpected table in test mock: ' + table);
    },
    channel: () => ({ send: channelSend }),
    storage: { from: () => ({ remove: vi.fn(async () => undefined) }) },
  };

  return {
    client: client as unknown as ReturnType<typeof createServerClient>,
    updates,
    enrichmentUpsert,
    channelSend,
  };
}

function mockRequest(body: Record<string, unknown>): NextRequest {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

function mockAuth() {
  vi.mocked(authenticateRequest).mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
    displayName: 'Tester',
  });
  vi.mocked(extractInitData).mockResolvedValue('init-data');
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
    id: 'worker-me',
    workspace_id: 'ws-1',
    source_id: 'profile-1',
    type: 'human',
    role: 'admin',
  } as never);
  vi.mocked(getTaskWritePermission).mockResolvedValue({
    canEdit: true,
    canDelete: true,
    canClaim: false,
    isAdmin: true,
    isCreator: false,
    isAssignee: false,
  } as never);
}

const params = { params: Promise.resolve({ id: TASK_ID }) };

describe('PATCH /api/tasks/[id] — ONIT-91 strict version CAS', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
  });

  it('expected_version не совпал — 409 version_conflict без записи (данные не перезаписаны)', async () => {
    const { client, updates, enrichmentUpsert, channelSend } = buildSupabase({
      task: baseTask({ version: 5, column: 'in_progress', title: 'Changed by other' }),
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ title: 'Stale edit', column: 'backlog', expected_version: 4 }),
      params,
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: expect.stringContaining('Версия задачи изменилась'),
      code: 'version_conflict',
      current_version: 5,
    });
    expect(updates).toHaveLength(0);
    expect(enrichmentUpsert).not.toHaveBeenCalled();
    expect(channelSend).not.toHaveBeenCalled();
  });

  it('гонка: SELECT вернул version=5, UPDATE по CAS вернул 0 строк — 409 без побочных записей', async () => {
    const { client, updates, enrichmentUpsert, channelSend } = buildSupabase({
      task: baseTask({ version: 5, column: 'in_progress' }),
      updateResult: {
        data: null,
        error: {
          code: 'PGRST116',
          message: 'JSON object requested, multiple (or no) rows returned',
          details: 'The result contains 0 rows',
        },
      },
      freshTask: { version: 6 },
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ column: 'backlog', expected_version: 5 }),
      params,
    );

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toMatchObject({
      code: 'version_conflict',
      current_version: 6,
    });
    expect(updates).toHaveLength(1);
    expect(updates[0].filters).toEqual([
      ['id', TASK_ID],
      ['workspace_id', 'ws-1'],
      ['version', 5],
    ]);
    expect(enrichmentUpsert).not.toHaveBeenCalled();
    expect(channelSend).not.toHaveBeenCalled();
  });

  it('совпавший expected_version — 200, UPDATE ограничен version=expected, без warning', async () => {
    const { client, updates, channelSend } = buildSupabase({
      task: baseTask({ version: 5 }),
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ title: 'Fresh edit', expected_version: 5 }),
      params,
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.task).toMatchObject({ title: 'Fresh edit', version: 6 });
    expect(json).not.toHaveProperty('warning');
    expect(updates).toHaveLength(1);
    expect(updates[0].filters).toEqual([
      ['id', TASK_ID],
      ['workspace_id', 'ws-1'],
      ['version', 5],
    ]);
    expect(updates[0].payload.title).toBe('Fresh edit');
    expect(channelSend).toHaveBeenCalledTimes(1);
  });

  it('legacy-клиент без expected_version всё равно получает CAS по версии из SELECT', async () => {
    const { client, updates } = buildSupabase({
      task: baseTask({ version: 5 }),
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(mockRequest({ title: 'Legacy edit' }), params);

    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(updates[0].filters).toContainEqual(['version', 5]);
  });

  it('некорректный expected_version — 400 без записи', async () => {
    const { client, updates } = buildSupabase({ task: baseTask({ version: 5 }) });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ title: 'Bad', expected_version: '5' }),
      params,
    );

    expect(res.status).toBe(400);
    expect(updates).toHaveLength(0);
  });

  it('гонка и задача удалена — 404 вместо 409', async () => {
    const { client, updates } = buildSupabase({
      task: baseTask({ version: 5 }),
      updateResult: { data: null, error: { code: 'PGRST116', message: '0 rows' } },
      freshTask: null,
    });
    vi.mocked(createServerClient).mockReturnValue(client);

    const res = await PATCH(
      mockRequest({ title: 'Gone', expected_version: 5 }),
      params,
    );

    expect(res.status).toBe(404);
    expect(updates).toHaveLength(1);
  });
});
