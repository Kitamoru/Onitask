// P1-3: handler-тесты POST /api/workspaces/[id]/members — защита owner,
// сохранение роли существующих участников, batch-insert новых.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { POST } from '@/app/api/workspaces/[id]/members/route';
import {
  authenticateRequest,
  extractInitData,
  getActiveWorkerInWorkspace,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const WS = 'ws-1';
const UA = '11111111-1111-4111-8111-111111111111';
const UB = '22222222-2222-4222-8222-222222222222';

type ExistingWorker = {
  id: string;
  source_id: string | null;
  role: string | null;
  is_active: boolean | null;
  display_name: string | null;
};

function makeDb(opts: {
  existing?: ExistingWorker[];
  profiles?: Array<{ id: string; display_name: string | null }>;
  insertError?: unknown;
  updateError?: unknown;
}) {
  const updates: Array<{ payload: unknown; eqs: Array<[string, unknown]> }> = [];
  const inserts: unknown[] = [];
  let profilesQueried = false;
  const filters: { workspaceId?: unknown; sourceIds?: unknown; profileIds?: unknown } = {};

  const client = {
    from(table: string) {
      if (table === 'workers') {
        return {
          select: () => {
            const chain: Record<string, any> = {};
            chain.eq = (col: string, val: unknown) => {
              if (col === 'workspace_id') filters.workspaceId = val;
              return chain;
            };
            chain.in = (col: string, vals: unknown) => {
              if (col === 'source_id') filters.sourceIds = vals;
              return Promise.resolve({ data: opts.existing ?? [], error: null });
            };
            return chain;
          },
          update: (payload: unknown) => {
            const entry = { payload, eqs: [] as Array<[string, unknown]> };
            updates.push(entry);
            const chain: Record<string, any> = {};
            chain.eq = (col: string, val: unknown) => {
              entry.eqs.push([col, val]);
              return chain;
            };
            chain.then = (resolve: (v: unknown) => unknown) =>
              resolve({ error: opts.updateError ?? null });
            return chain;
          },
          insert: (rows: unknown) => {
            inserts.push(rows);
            return Promise.resolve({ error: opts.insertError ?? null });
          },
        };
      }
      if (table === 'profiles') {
        return {
          select: () => ({
            in: (col: string, vals: unknown) => {
              profilesQueried = true;
              if (col === 'id') filters.profileIds = vals;
              return Promise.resolve({ data: opts.profiles ?? [], error: null });
            },
          }),
        };
      }
      return {};
    },
  } as never;

  return {
    client,
    updates,
    inserts,
    filters,
    profilesQueried: () => profilesQueried,
  };
}

function request(body: Record<string, unknown>): NextRequest {
  return { json: async () => body } as unknown as NextRequest;
}

const params = { params: Promise.resolve({ id: WS }) };

function setup(db: ReturnType<typeof makeDb>, role = 'owner') {
  vi.mocked(extractInitData).mockResolvedValue('init-data');
  vi.mocked(authenticateRequest).mockResolvedValue({ authenticated: true, profileId: 'profile-1' } as never);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
    id: 'actor-1',
    workspace_id: WS,
    source_id: 'profile-1',
    type: 'human',
    role,
  } as never);
  vi.mocked(createServerClient).mockReturnValue(db.client);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/workspaces/[id]/members — P1-3', () => {
  it('owner в списке → 403 owner_protected и ни одной записи', async () => {
    const db = makeDb({
      existing: [{ id: 'w-owner', source_id: UA, role: 'owner', is_active: true, display_name: 'Owner' }],
      profiles: [{ id: UA, display_name: 'Owner' }, { id: UB, display_name: 'New' }],
    });
    setup(db);
    const res = await POST(request({ source_ids: [UA, UB] }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('owner_protected');
    expect(db.updates).toHaveLength(0);
    expect(db.inserts).toHaveLength(0);
    expect(db.profilesQueried()).toBe(false);
  });

  it('сохраняет роль admin, реактивирует и обновляет имя; нового — member', async () => {
    const db = makeDb({
      existing: [{ id: 'w-admin', source_id: UA, role: 'admin', is_active: false, display_name: 'Старое' }],
      profiles: [{ id: UA, display_name: 'Новое' }, { id: UB, display_name: 'Новый' }],
    });
    setup(db);
    const res = await POST(request({ source_ids: [UA, UB] }), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, added: 2 });
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].payload).toEqual({ is_active: true, display_name: 'Новое' });
    expect(db.updates[0].eqs).toContainEqual(['id', 'w-admin']);
    expect(db.updates[0].eqs).toContainEqual(['workspace_id', WS]);
    expect(db.inserts).toEqual([
      [
        {
          workspace_id: WS,
          source_id: UB,
          type: 'human',
          role: 'member',
          display_name: 'Новый',
          is_active: true,
        },
      ],
    ]);
    expect(db.filters.sourceIds).toEqual([UA, UB]);
  });

  it('активный участник с тем же именем не пишется повторно', async () => {
    const db = makeDb({
      existing: [{ id: 'w-1', source_id: UA, role: 'member', is_active: true, display_name: 'Имя' }],
      profiles: [{ id: UA, display_name: 'Имя' }],
    });
    setup(db);
    const res = await POST(request({ source_ids: [UA] }), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, added: 1 });
    expect(db.updates).toHaveLength(0);
    expect(db.inserts).toHaveLength(0);
  });

  it('дубли source_ids схлопываются', async () => {
    const db = makeDb({ existing: [], profiles: [{ id: UA, display_name: 'A' }] });
    setup(db);
    const res = await POST(request({ source_ids: [UA, UA] }), params);
    expect(res.status).toBe(200);
    expect(db.inserts).toHaveLength(1);
    expect((db.inserts[0] as unknown[]).length).toBe(1);
    expect(await res.json()).toEqual({ success: true, added: 1 });
  });

  it('некорректные source_ids (не UUID / >100) → 400 без обращения к БД', async () => {
    const db = makeDb({});
    setup(db);
    const bad = await POST(request({ source_ids: ['not-a-uuid'] }), params);
    expect(bad.status).toBe(400);
    expect(createServerClient).not.toHaveBeenCalled();

    const many = Array.from({ length: 101 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    vi.mocked(createServerClient).mockClear();
    const tooMany = await POST(request({ source_ids: many }), params);
    expect(tooMany.status).toBe(400);
    expect(createServerClient).not.toHaveBeenCalled();
  });

  it('ошибка insert → 500 (без молчаливого частичного успеха)', async () => {
    const db = makeDb({
      existing: [],
      profiles: [{ id: UA, display_name: 'A' }],
      insertError: { message: 'db down' },
    });
    setup(db);
    const res = await POST(request({ source_ids: [UA] }), params);
    expect(res.status).toBe(500);
  });
});
