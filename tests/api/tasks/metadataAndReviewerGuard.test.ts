// P1-1: handler-тесты PATCH/POST /api/tasks — metadata whitelist/merge и
// правила смены проверяющего (Q2). Вызывают реальные обработчики маршрутов.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
  getTaskWritePermission: vi.fn(),
  getDefaultWorkspaceId: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@core/taskEnrichment', () => ({
  enrichTaskRow: vi.fn((row: unknown) => row),
  enrichTaskRowsBatch: vi.fn(async (rows: unknown[]) => rows),
}));

import { PATCH } from '@/app/api/tasks/[id]/route';
import { POST } from '@/app/api/tasks/route';
import {
  authenticateRequest,
  extractInitData,
  getActiveWorkerInWorkspace,
  getDefaultWorkspaceId,
  getTaskWritePermission,
  isWorkspaceMember,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';
import {
  INVALID_REVIEWER_MESSAGE,
  REVIEWER_CHANGE_FORBIDDEN,
  SELF_REVIEW_FORBIDDEN,
} from '@/lib/reviewDecision';

type TaskRow = {
  workspace_id: string;
  column: string;
  version: number;
  created_by: string | null;
  assigned_to: string | null;
  reviewer_id: string | null;
  metadata: Record<string, unknown> | null;
  parent_task_id?: string | null;
};

const baseTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  workspace_id: 'ws-1',
  column: 'in_progress',
  version: 1,
  created_by: 'creator-1',
  assigned_to: 'assignee-1',
  reviewer_id: null,
  metadata: { review_pending: true, dispatch_blocked: false },
  parent_task_id: null,
  ...over,
});

function request(body: Record<string, unknown>): NextRequest {
  return { json: async () => body, headers: { get: () => null } } as unknown as NextRequest;
}

const params = { params: Promise.resolve({ id: 'task-1' }) };

function makePatchDb(task: TaskRow, reviewerRow: { id: string } | null = { id: 'reviewer-2' }) {
  const updates: Record<string, unknown>[] = [];
  const workerEqs: Array<[string, unknown]> = [];
  let workerQueried = false;
  const client = {
    from(table: string) {
      if (table === 'workspace_settings') {
        const c: Record<string, any> = {};
        c.select = () => c;
        c.eq = () => c;
        c.maybeSingle = async () => ({ data: null, error: null });
        return c;
      }
      if (table === 'workers') {
        const c: Record<string, any> = {};
        c.select = () => c;
        c.eq = (col: string, val: unknown) => {
          workerEqs.push([col, val]);
          return c;
        };
        c.maybeSingle = async () => {
          workerQueried = true;
          return { data: reviewerRow, error: null };
        };
        return c;
      }
      if (table === 'tasks') {
        return {
          select: () => {
            const c: Record<string, any> = {};
            c.eq = () => c;
            c.maybeSingle = async () => ({ data: task, error: null });
            return c;
          },
          update: (payload: Record<string, unknown>) => {
            updates.push(payload);
            const c: Record<string, any> = {};
            c.eq = () => c;
            c.select = () => ({
              single: async () => ({ data: { ...task, ...payload }, error: null }),
            });
            return c;
          },
        };
      }
      const empty: Record<string, any> = {};
      empty.select = () => empty;
      empty.eq = () => empty;
      empty.maybeSingle = async () => ({ data: null, error: null });
      return empty;
    },
    channel: () => ({ send: async () => undefined }),
  };
  return { client: client as never, updates, workerEqs, workerQueried: () => workerQueried };
}

function setupPatch(
  task: TaskRow,
  opts: { role?: string; actorId?: string; reviewerRow?: { id: string } | null } = {},
) {
  vi.mocked(getTaskWritePermission).mockResolvedValue({ canEdit: true, canClaim: false } as never);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
    id: opts.actorId ?? 'worker-me',
    workspace_id: task.workspace_id,
    source_id: 'profile-1',
    type: 'human',
    role: opts.role ?? 'member',
  } as never);
  const db = makePatchDb(task, opts.reviewerRow === undefined ? { id: 'reviewer-2' } : opts.reviewerRow);
  vi.mocked(createServerClient).mockReturnValue(db.client);
  return db;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(extractInitData).mockResolvedValue('init-data');
  vi.mocked(authenticateRequest).mockResolvedValue({ authenticated: true, profileId: 'profile-1' } as never);
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(getDefaultWorkspaceId).mockResolvedValue('ws-1');
});

describe('PATCH /api/tasks/[id] — metadata (P1-1)', () => {
  it('сохраняет серверные ключи и обновляет только external_links', async () => {
    const db = setupPatch(baseTask());
    const res = await PATCH(
      request({
        metadata: {
          external_links: [{ label: ' Docs ', url: ' https://example.com/a ' }],
          review_pending: false,
          dispatch_blocked: false,
        },
      }),
      params,
    );
    expect(res.status).toBe(200);
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].metadata).toEqual({
      review_pending: true,
      dispatch_blocked: false,
      external_links: [{ label: 'Docs', url: 'https://example.com/a' }],
    });
  });

  it('metadata без external_links (например review_pending:false) не пишется вовсе', async () => {
    const db = setupPatch(baseTask());
    const res = await PATCH(request({ metadata: { review_pending: false } }), params);
    expect(res.status).toBe(200);
    expect(db.updates).toHaveLength(1);
    expect('metadata' in db.updates[0]).toBe(false);
  });

  it('невалидный external_links → 400 и запись не делается', async () => {
    const db = setupPatch(baseTask());
    const res = await PATCH(
      request({ metadata: { external_links: [{ label: 'x', url: 'javascript:alert(1)' }] } }),
      params,
    );
    expect(res.status).toBe(400);
    expect(db.updates).toHaveLength(0);
  });
});

describe('PATCH /api/tasks/[id] — reviewer_id (Q2)', () => {
  it('member не может назначить проверяющим себя (self-review) → 403', async () => {
    const db = setupPatch(baseTask({ reviewer_id: null, column: 'in_progress' }), {
      actorId: 'worker-me',
      role: 'member',
    });
    const res = await PATCH(request({ reviewer_id: 'worker-me' }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(SELF_REVIEW_FORBIDDEN);
    expect(db.updates).toHaveLength(0);
    expect(db.workerQueried()).toBe(false);
  });

  it('member не может снять уже назначенного проверяющего → 403', async () => {
    const db = setupPatch(baseTask({ reviewer_id: 'reviewer-1' }), { role: 'member' });
    const res = await PATCH(request({ reviewer_id: null }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(REVIEWER_CHANGE_FORBIDDEN);
    expect(db.updates).toHaveLength(0);
  });

  it('member не может заменить уже назначенного проверяющего → 403', async () => {
    const db = setupPatch(baseTask({ reviewer_id: 'reviewer-1' }), { role: 'member' });
    const res = await PATCH(request({ reviewer_id: 'reviewer-2' }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(REVIEWER_CHANGE_FORBIDDEN);
    expect(db.updates).toHaveLength(0);
  });

  it('member может назначить первого проверяющего (не себя, вне review)', async () => {
    const db = setupPatch(baseTask({ reviewer_id: null, column: 'in_progress' }), {
      actorId: 'worker-me',
      role: 'member',
      reviewerRow: { id: 'reviewer-2' },
    });
    const res = await PATCH(request({ reviewer_id: 'reviewer-2' }), params);
    expect(res.status).toBe(200);
    expect(db.updates[0].reviewer_id).toBe('reviewer-2');
    expect(db.workerEqs).toContainEqual(['workspace_id', 'ws-1']);
    expect(db.workerEqs).toContainEqual(['type', 'human']);
    expect(db.workerEqs).toContainEqual(['is_active', true]);
  });

  it('member не может назначить проверяющего в колонке review → 403', async () => {
    const db = setupPatch(baseTask({ reviewer_id: null, column: 'review' }), { role: 'member' });
    const res = await PATCH(request({ reviewer_id: 'reviewer-2' }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(REVIEWER_CHANGE_FORBIDDEN);
    expect(db.updates).toHaveLength(0);
  });

  it('невалидный проверяющий (агент/неактивный/чужой) → 400', async () => {
    const db = setupPatch(baseTask({ reviewer_id: null }), {
      reviewerRow: null,
    });
    const res = await PATCH(request({ reviewer_id: 'agent-1' }), params);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(INVALID_REVIEWER_MESSAGE);
    expect(db.updates).toHaveLength(0);
  });

  it('admin может снять назначенного проверяющего (null) и заменить его', async () => {
    const db1 = setupPatch(baseTask({ reviewer_id: 'reviewer-1' }), {
      actorId: 'admin-1',
      role: 'admin',
    });
    const res1 = await PATCH(request({ reviewer_id: null }), params);
    expect(res1.status).toBe(200);
    expect(db1.updates[0].reviewer_id).toBeNull();

    const db2 = setupPatch(baseTask({ reviewer_id: 'reviewer-1' }), {
      actorId: 'admin-1',
      role: 'admin',
      reviewerRow: { id: 'reviewer-2' },
    });
    const res2 = await PATCH(request({ reviewer_id: 'reviewer-2' }), params);
    expect(res2.status).toBe(200);
    expect(db2.updates[0].reviewer_id).toBe('reviewer-2');
  });
});

function makePostDb() {
  const inserts: Record<string, unknown>[] = [];
  const client = {
    from(table: string) {
      if (table === 'workspace_settings') {
        const c: Record<string, any> = {};
        c.select = () => c;
        c.eq = () => c;
        c.maybeSingle = async () => ({
          data: { enable_cognitive_budget: true, story_points_config: { enabled: false } },
          error: null,
        });
        return c;
      }
      if (table === 'tasks') {
        return {
          insert: (payload: Record<string, unknown>) => {
            inserts.push(payload);
            return {
              select: () => ({
                single: async () => ({
                  data: { id: 'task-new', title: payload.title, version: 1, ...payload },
                  error: null,
                }),
              }),
            };
          },
        };
      }
      return {};
    },
  };
  return { client: client as never, inserts };
}

function setupPost() {
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
    id: 'worker-1',
    workspace_id: 'ws-1',
    source_id: 'profile-1',
    type: 'human',
    role: 'member',
  } as never);
  const db = makePostDb();
  vi.mocked(createServerClient).mockReturnValue(db.client);
  return db;
}

describe('POST /api/tasks — metadata (P1-1)', () => {
  it('сохраняет только external_links, серверный review_pending не попадает в insert', async () => {
    const db = setupPost();
    const res = await POST(
      request({
        title: 'Task',
        workspace_id: 'ws-1',
        metadata: {
          review_pending: true,
          external_links: [{ label: 'Docs', url: 'https://example.com' }],
        },
      }),
    );
    expect(res.status).toBe(201);
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0].metadata).toEqual({
      external_links: [{ label: 'Docs', url: 'https://example.com' }],
    });
  });

  it('metadata только с серверными ключами → metadata: null', async () => {
    const db = setupPost();
    const res = await POST(
      request({ title: 'Task', workspace_id: 'ws-1', metadata: { review_pending: true } }),
    );
    expect(res.status).toBe(201);
    expect(db.inserts[0].metadata).toBeNull();
  });

  it('невалидный external_links → 400, insert не вызывается', async () => {
    const db = setupPost();
    const res = await POST(
      request({ title: 'Task', workspace_id: 'ws-1', metadata: { external_links: 'bad' } }),
    );
    expect(res.status).toBe(400);
    expect(db.inserts).toHaveLength(0);
  });
});
