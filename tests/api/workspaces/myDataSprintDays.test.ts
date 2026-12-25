import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Регресс: SprintInfo для FlowBoard отдавался с захардкоженными
 * daysElapsed: 0, totalDays: 7 — карточка спринта всегда показывала «0/7 дней».
 * Тест исполняет реальный POST /api/workspaces/my-data со спринтом 18–30 декабря
 * при зафиксированной дате 25 декабря и проверяет счётчик в ответе.
 */

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({ authenticateRequest: mockAuthenticateRequest }));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));
vi.mock('@core/taskEnrichment', () => ({
  enrichTaskRowsBatch: vi.fn(async (rows: unknown[]) => rows),
}));
vi.mock('@/lib/sprintSummary', () => ({
  buildSprintsByWorkspace: vi.fn(() => ({})),
}));

import { POST } from '@/app/api/workspaces/my-data/route';

const TABLE_DATA: Record<string, unknown[]> = {
  workers: [
    {
      id: 'worker-1',
      workspace_id: 'ws-1',
      source_id: 'profile-1',
      type: 'human',
      role: 'owner',
      display_name: 'Owner',
      is_active: true,
    },
  ],
  workspaces: [{ id: 'ws-1', name: 'Onitask', slug: 'onit', task_prefix: 'ONIT' }],
  tasks: [],
  task_enrichments: [],
  workspace_settings: [],
  review_backlog: [],
  stuck_tasks: [],
  orphan_blockers: [],
  pending_escalations: [],
  sprints: [
    {
      id: 'sprint-1',
      workspace_id: 'ws-1',
      name: 'Декабрь',
      goal: '',
      status: 'active',
      start_date: '2026-12-18',
      end_date: '2026-12-30',
      capacity: 20,
      created_at: '2026-12-01T00:00:00Z',
    },
  ],
  task_column_history: [],
  profiles: [],
  waiting_agent_tasks: [],
};

function createMockClient() {
  const from = vi.fn((table: string) => {
    const query: Record<string, unknown> = {
      select: () => query,
      eq: () => query,
      in: () => query,
      order: () => query,
      limit: () => query,
      single: async () => ({ data: null, error: null }),
      maybeSingle: async () => ({ data: null, error: null }),
      then: (
        resolve: (value: { data: unknown; error: null }) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve({ data: TABLE_DATA[table] ?? [], error: null }).then(resolve, reject),
    };
    return query;
  });
  return { from };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

describe('POST /api/workspaces/my-data: дни спринта', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 25, 12, 0, 0));
    vi.clearAllMocks();
    mockAuthenticateRequest.mockResolvedValue({
      authenticated: true,
      profileId: 'profile-1',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('отдаёт реальные daysElapsed/totalDays спринта 18–30 декабря на 25 декабря', async () => {
    mockCreateServerClient.mockReturnValue(createMockClient());

    const response = await POST(request({ init_data: 'x', workspace_id: 'ws-1', partial: true }));
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.metrics?.sprint).toBeTruthy();
    expect(payload.data.metrics.sprint.daysElapsed).toBe(7);
    expect(payload.data.metrics.sprint.totalDays).toBe(13);
  });
});
