// POST /api/tasks/export — CSV/JSON-выгрузка, права и формат файла.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { POST } from '@/app/api/tasks/export/route';
import { authenticateRequest, extractInitData, isWorkspaceMember } from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const TASK = {
  id: 'task-1',
  task_number: 7,
  title: 'Починить ленту',
  description: 'Описание, с "кавычками"',
  column: 'in_progress',
  priority: 'high',
  deadline: '2026-12-31T10:00:00Z',
  tags: ['срочно', 'бекенд'],
  assigned_to: 'worker-1',
  created_by: 'worker-1',
  reviewer_id: null,
  sprint_id: 'sprint-1',
  parent_task_id: null,
  subtask_index: null,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-02T10:00:00Z',
};

function makeClient(opts: { tasks?: Array<Record<string, unknown>> } = {}) {
  const from = vi.fn((table: string) => {
    if (table === 'workspaces') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: 'ws-1', slug: 'acme', task_prefix: 'AC' },
              error: null,
            }),
          }),
        }),
      };
    }
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.order = () => chain;
    chain.range = () => chain;
    chain.then = (resolve: (v: unknown) => unknown) =>
      resolve(
        table === 'tasks'
          ? { data: opts.tasks ?? [TASK], error: null }
          : table === 'workers'
            ? { data: [{ id: 'worker-1', display_name: 'Иван' }], error: null }
            : table === 'sprints'
              ? { data: [{ id: 'sprint-1', name: 'Спринт 1' }], error: null }
              : { data: [], error: null },
      );
    return chain;
  });
  return { from };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

async function call(body: Record<string, unknown>) {
  return POST(request(body));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequest).mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
  } as never);
  vi.mocked(extractInitData).mockResolvedValue('init');
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(createServerClient).mockReturnValue(makeClient() as never);
});

describe('POST /api/tasks/export', () => {
  it('CSV: BOM, заголовки, экранирование, имена исполнителя/спринта', async () => {
    const res = await call({ workspace_id: 'ws-1', format: 'csv' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toContain('tasks-acme-');
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Response.text() по спецификации снимает BOM — проверяем сырые байты.
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8').decode(bytes);
    expect(text).toContain('id,full_id,title,description,column,priority,deadline,tags,assignee_id');
    expect(text).toContain('AC-7');
    expect(text).toContain('"Описание, с ""кавычками"""');
    expect(text).toContain('срочно;бекенд');
    expect(text).toContain('Иван');
    expect(text).toContain('Спринт 1');
  });

  it('JSON: count и обогащённые поля', async () => {
    const res = await call({ workspace_id: 'ws-1', format: 'json' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const json = await res.json();
    expect(json.count).toBe(1);
    expect(json.tasks[0]).toMatchObject({
      full_id: 'AC-7',
      assignee_name: 'Иван',
      sprint_name: 'Спринт 1',
      tags: 'срочно;бекенд',
    });
  });

  it('400 без workspace_id, 403 не-члену, 401 без авторизации', async () => {
    let res = await call({});
    expect(res.status).toBe(400);

    vi.mocked(isWorkspaceMember).mockResolvedValue(false);
    res = await call({ workspace_id: 'ws-foreign' });
    expect(res.status).toBe(403);

    vi.mocked(authenticateRequest).mockResolvedValue({
      authenticated: false,
      status: 401,
      error: 'bad',
    } as never);
    res = await call({ workspace_id: 'ws-1' });
    expect(res.status).toBe(401);
  });
});
