import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({ authenticateRequest: mockAuthenticateRequest }));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { POST } from '@/app/api/attention/queue/route';

interface Result {
  data?: unknown;
  error?: unknown;
}

const OVERLOAD_ROW = {
  id: 'worker-1',
  display_name: 'Аня',
  workspace_id: 'ws-1',
  total_load: 9,
  threshold: 6,
};

const STALE_STATE_ROW = {
  workspace_id: 'ws-1',
  item_kind: 'overload',
  item_ref: 'worker-2',
  processed_at: '2026-12-11T00:00:00Z',
  snoozed_until: null,
};

/**
 * Заглушка под чтение очереди: все запросы — цепочки select/eq/in/is, которые
 * роут ожидает как thenable. Удаление строк состояния пишется в `deletes`.
 */
function makeClient(options: { deleteError?: unknown } = {}) {
  const deletes: Array<Record<string, string>> = [];

  const from = vi.fn((table: string) => {
    const columns: string[] = [];
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn((column: string) => {
      columns.push(column);
      return chain;
    });
    chain.in = vi.fn((column: string) => {
      columns.push(column);
      return chain;
    });
    chain.is = vi.fn((column: string) => {
      columns.push(column);
      return chain;
    });
    chain.delete = vi.fn(() => {
      const current: Record<string, string> = { table };
      return {
        eq(column: string, value: string) {
          current[column] = value;
          return {
            eq(column2: string, value2: string) {
              current[column2] = value2;
              return {
                eq(column3: string, value3: string) {
                  current[column3] = value3;
                  deletes.push({ ...current });
                  return Promise.resolve({ error: options.deleteError ?? null });
                },
              };
            },
          };
        },
      };
    });
    chain.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) => {
      let result: Result = { data: [], error: null };
      if (table === 'workers' && columns.includes('is_active')) {
        // Полный список участников: зритель очереди — перегруженный участник,
        // его сигнал ему и показываем.
        result = {
          data: [
            {
              id: 'worker-1',
              workspace_id: 'ws-1',
              type: 'human',
              role: 'member',
              source_id: 'profile-1',
              display_name: 'Аня',
            },
          ],
          error: null,
        };
      } else if (table === 'workers' && columns.includes('source_id')) {
        result = { data: [{ workspace_id: 'ws-1' }], error: null };
      } else if (table === 'overloaded_workers') {
        result = { data: [OVERLOAD_ROW], error: null };
      } else if (table === 'attention_item_state') {
        result = { data: [STALE_STATE_ROW], error: null };
      }
      return Promise.resolve(result).then(resolve, reject);
    };
    return chain;
  });

  return { client: { from }, deletes };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

const BODY = { init_data: 'x', scope: 'workspace', workspace_id: 'ws-1' };

describe('POST /api/attention/queue — сброс устаревших отметок перегрузки', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
  });

  it('удаляет отметку участника, которого больше нет в overloaded_workers', async () => {
    const { client, deletes } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(200);
    expect(deletes).toEqual([
      {
        table: 'attention_item_state',
        workspace_id: 'ws-1',
        item_kind: 'overload',
        item_ref: 'worker-2',
      },
    ]);
  });

  it('ошибка очистки не ломает выдачу очереди', async () => {
    const { client } = makeClient({ deleteError: { message: 'boom' } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request(BODY));

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.success).toBe(true);
    // Перегруженный участник в выдаче остаётся — очистка не влияет на текущую страницу.
    expect(payload.data.items.map((item: { id: string }) => item.id)).toContain('overload:worker-1');
  });
});
