// PATCH /api/tasks/[id] — простановка актора перемещения (HIST-ACTOR).
//
// Проверка ПРОВОДКИ: роут реально выполняется, и в фейковый клиент уходит
// UPDATE в task_column_history с moved_by актора и фильтрами по
// (task_id, task_version). Это поведенческий тест (AGENTS.md §5): если убрать
// вызов stampTaskMoveActor из роута, тест падает.
//
// Почему версия берётся из вернувшейся строки: bump_task_version инкрементит
// версию задачи ДО срабатывания триггера истории, поэтому в строке истории
// лежит версия ПОСЛЕ перемещения — ровно та, что вернул UPDATE.
import { describe, it, expect, vi } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
  getTaskWritePermission: vi.fn(),
}));
vi.mock('@core/supabase', () => ({
  createServerClient: vi.fn(),
}));
vi.mock('@core/taskEnrichment', () => ({
  enrichTaskRow: vi.fn((row: unknown) => row),
}));

import { PATCH } from '@/app/api/tasks/[id]/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
  getTaskWritePermission,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';
import { getTaskPermission } from '@/lib/taskPermissions';

type Call = {
  table: string;
  op: string;
  payload?: unknown;
  filters: Array<[string, unknown]>;
};

const TASK_ID = 'task-1';

function buildSupabase(taskRow: Record<string, unknown>) {
  const calls: Call[] = [];
  let tasksReads = 0;

  const client = {
    from(table: string) {
      const call: Call = { table, op: 'select', filters: [] };
      calls.push(call);
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = (columns?: string) => {
        // UPDATE-запрос тоже заканчивается .select(...) (RETURNING) — операция
        // остаётся 'update', payload не перетирается списком колонок.
        if (call.op !== 'update') {
          call.op = 'select';
          call.payload = columns;
        }
        return self();
      };
      chain.update = (payload: unknown) => {
        call.op = 'update';
        call.payload = payload;
        return self();
      };
      chain.upsert = (payload: unknown) => {
        call.op = 'upsert';
        call.payload = payload;
        return self();
      };
      chain.eq = (column: string, value: unknown) => {
        call.filters.push([column, value]);
        return self();
      };
      chain.is = (column: string, value: unknown) => {
        call.filters.push([column, value]);
        return self();
      };
      chain.limit = () => self();
      chain.maybeSingle = async () => {
        if (table === 'tasks') {
          tasksReads += 1;
          // Первый SELECT по tasks — чтение задачи перед правкой.
          return { data: tasksReads === 1 ? taskRow : null, error: null };
        }
        return { data: null, error: null };
      };
      chain.single = async () => ({
        // Строка ПОСЛЕ UPDATE: версия инкрементнута триггером.
        data: table === 'tasks' ? { ...taskRow, version: 2 } : null,
        error: null,
      });
      chain.then = (resolve: (value: unknown) => unknown) =>
        resolve({
          // UPDATE в task_column_history возвращает обновлённые строки
          // (RETURNING) — в проде строка одна.
          data: table === 'task_column_history' ? [{ id: 'history-1' }] : [],
          error: null,
        });
      return chain;
    },
    channel: () => ({ send: async () => undefined }),
    storage: { from: () => ({ remove: async () => undefined }) },
  };

  return { client, calls };
}

function setup(taskRow: Record<string, unknown>) {
  const actor = {
    id: 'worker-me',
    workspace_id: 'ws-1',
    source_id: 'profile-1',
    type: 'human',
    role: 'member',
  };
  vi.mocked(authenticateRequest).mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
    displayName: 'Tester',
  });
  vi.mocked(extractInitData).mockResolvedValue('init-data');
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue(actor as never);
  vi.mocked(getTaskWritePermission).mockResolvedValue(
    getTaskPermission(
      {
        created_by: 'worker-me',
        assigned_to: 'worker-me',
        column: 'in_progress',
      },
      { workerId: 'worker-me', role: 'member' },
    ),
  );

  const { client, calls } = buildSupabase(taskRow);
  vi.mocked(createServerClient).mockReturnValue(client as never);
  return calls;
}

function mockRequest(body: Record<string, unknown>) {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

const baseTask = {
  version: 1,
  workspace_id: 'ws-1',
  column: 'in_progress',
  reviewer_id: null,
  metadata: {},
  created_by: 'worker-me',
  assigned_to: 'worker-me',
  parent_task_id: null,
};

describe('PATCH /api/tasks/[id] — актор перемещения', () => {
  it('проставляет moved_by в историю по (task_id, task_version)', async () => {
    const calls = setup(baseTask);

    const res = await PATCH(mockRequest({ column: 'review' }), {
      params: Promise.resolve({ id: TASK_ID }),
    });

    expect(res.status).toBe(200);

    const stamp = calls.find(
      (c) => c.table === 'task_column_history' && c.op === 'update',
    );
    expect(stamp).toBeDefined();
    expect(stamp?.payload).toEqual({ moved_by: 'worker-me' });
    expect(stamp?.filters).toEqual([
      ['task_id', TASK_ID],
      ['task_version', 2],
      ['moved_by', null],
    ]);
  });

  it('колонку не меняли — историю не трогаем', async () => {
    const calls = setup(baseTask);

    const res = await PATCH(mockRequest({ title: 'новое имя' }), {
      params: Promise.resolve({ id: TASK_ID }),
    });

    expect(res.status).toBe(200);
    expect(
      calls.some((c) => c.table === 'task_column_history'),
    ).toBe(false);
  });
});
