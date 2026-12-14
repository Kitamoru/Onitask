import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Регресс: «после перехода Стол ↔ Flowboard доска пустая, остались заголовки».
 *
 * Если запрос tasks падал (таймаут statement, сеть), роут логировал ошибку и
 * отвечал `success: true` с пустым списком задач. Клиент применял [] и стирал
 * доску. Теперь ошибка запроса задач — это 500: клиент сохраняет прежние
 * данные и показывает ошибку/повтор вместо пустой доски.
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
    { id: 'w-1', workspace_id: 'ws-1', source_id: 'profile-1', type: 'human', role: 'owner', display_name: 'U', is_active: true },
  ],
  workspaces: [{ id: 'ws-1', name: 'Onitask', slug: 'onit', task_prefix: 'ONIT' }],
};

function createClient(tasksError: boolean) {
  const from = vi.fn((table: string) => {
    const query: Record<string, unknown> = {
      select: () => query,
      eq: () => query,
      in: () => query,
      order: () => query,
      limit: () => query,
      single: async () => ({ data: null, error: null }),
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
        Promise.resolve(
          table === 'tasks' && tasksError
            ? { data: null, error: { message: 'canceling statement due to statement timeout' } }
            : { data: TABLE_DATA[table] ?? [], error: null },
        ).then(resolve, reject),
    };
    return query;
  });
  return { from };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

describe('POST /api/workspaces/my-data: ошибка запроса задач', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
  });

  it('отвечает 500, а не success с пустым списком задач', async () => {
    mockCreateServerClient.mockReturnValue(createClient(true));

    const response = await POST(request({ init_data: 'x', workspace_id: 'ws-1', partial: true }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'tasks_query_failed' });
  });

  it('при успешном запросе задач отвечает 200', async () => {
    mockCreateServerClient.mockReturnValue(createClient(false));

    const response = await POST(request({ init_data: 'x', workspace_id: 'ws-1', partial: true }));

    expect(response.status).toBe(200);
  });
});
