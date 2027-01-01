// P1-2: PUT /api/workspaces — только активный owner/admin.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
});

vi.mock('@/lib/telegram/validate', () => ({
  validateTelegramInitData: vi.fn(async () => ({ valid: true, user: { id: 42 } })),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { PUT } from '@/app/api/workspaces/route';
import { createServerClient } from '@core/supabase';

function request(body: Record<string, unknown>): NextRequest {
  return { json: async () => body } as unknown as NextRequest;
}

function makeDb(worker: { role: string; is_active: boolean | null } | null) {
  const workspaceUpdates: unknown[] = [];
  const workerSelects: string[] = [];
  const client = {
    from(table: string) {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: 'profile-1', telegram_id: 42 }, error: null }),
            }),
          }),
        };
      }
      if (table === 'workers') {
        return {
          select: (cols: string) => {
            workerSelects.push(cols);
            const c: Record<string, any> = {};
            c.eq = () => c;
            c.maybeSingle = async () => ({ data: worker, error: null });
            return c;
          },
        };
      }
      if (table === 'workspaces') {
        return {
          update: (payload: unknown) => {
            workspaceUpdates.push(payload);
            return {
              eq: () => ({
                select: () => ({
                  single: async () => ({
                    data: { id: 'ws-1', name: 'New', slug: 'ws', task_prefix: 'WS' },
                    error: null,
                  }),
                }),
              }),
            };
          },
        };
      }
      return {};
    },
  };
  return { client: client as never, workspaceUpdates, workerSelects };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PUT /api/workspaces — P1-2 (только активный owner/admin)', () => {
  it('member → 403, workspace не обновляется', async () => {
    const db = makeDb({ role: 'member', is_active: true });
    vi.mocked(createServerClient).mockReturnValue(db.client);
    const res = await PUT(request({ init_data: 'init', workspace_id: 'ws-1', name: 'New' }));
    expect(res.status).toBe(403);
    expect(db.workspaceUpdates).toHaveLength(0);
  });

  it('inactive owner → 403, workspace не обновляется', async () => {
    const db = makeDb({ role: 'owner', is_active: false });
    vi.mocked(createServerClient).mockReturnValue(db.client);
    const res = await PUT(request({ init_data: 'init', workspace_id: 'ws-1', name: 'New' }));
    expect(res.status).toBe(403);
    expect(db.workspaceUpdates).toHaveLength(0);
  });

  it.each(['owner', 'admin'])('активный %s → 200, name обновляется', async (role) => {
    const db = makeDb({ role, is_active: true });
    vi.mocked(createServerClient).mockReturnValue(db.client);
    const res = await PUT(request({ init_data: 'init', workspace_id: 'ws-1', name: 'New' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, data: { workspace: { name: 'New' } } });
    expect(db.workspaceUpdates).toEqual([{ name: 'New' }]);
    expect(db.workerSelects[0]).toContain('is_active');
  });
});
