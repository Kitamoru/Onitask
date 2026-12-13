import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Регресс: доска Onitask (223 задачи) грузилась через раз пустой.
 *
 * `my-data` брал `select('*')` по tasks — вместе с колонками векторов
 * doc-rag (embedding, embedding_hash, embedding_updated_at). На этой доске
 * одних embedding'ов было 1.07 МБ текста: сервер тянул их из Postgres,
 * отдавал в JSON и клиент их выбрасывал. Экран оставался пустым, причём
 * не каждый раз — зависело от того, успел ли ответ в клиентский таймаут.
 *
 * Тест проверяет НЕ текст исходника, а реальный вызов: роут выполняется,
 * а перехваченный аргумент `select()` для таблицы tasks не содержит
 * векторных колонок. Если кто-то вернёт `select('*')` или добавит колонку
 * embedding в список — тест упадёт.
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

/** Данные таблиц, которые роут читает. */
const TABLE_DATA: Record<string, unknown[]> = {
  workers: [
    {
      id: 'agent-1',
      workspace_id: 'ws-1',
      source_id: 'profile-1',
      type: 'agent',
      role: 'executor',
      display_name: 'Agent',
      is_active: true,
    },
  ],
  workspaces: [{ id: 'ws-1', name: 'Onitask', slug: 'onit', task_prefix: 'ONIT' }],
  tasks: [
    {
      id: 'task-1',
      workspace_id: 'ws-1',
      task_number: 41,
      title: 'Задача',
      column: 'in_progress',
      assigned_to: 'agent-1',
      sprint_id: null,
    },
  ],
  task_enrichments: [],
  workspace_settings: [],
  attention_risk_pulse: [],
  review_backlog: [],
  stuck_tasks: [],
  orphan_blockers: [],
  pending_escalations: [],
  sprints: [],
  task_column_history: [],
  profiles: [],
  waiting_agent_tasks: [],
};

/** Клиент Supabase: фиксирует аргументы select() по каждой таблице. */
function createMockClient() {
  const selectsByTable = new Map<string, string[]>();

  const from = vi.fn((table: string) => {
    const selects: string[] = [];
    selectsByTable.set(table, selects);

    const query: Record<string, unknown> = {
      select: (columns: string) => {
        selects.push(columns);
        return query;
      },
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

  return { client: { from }, selectsByTable };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

describe('POST /api/workspaces/my-data: payload задач без векторов', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateRequest.mockResolvedValue({
      authenticated: true,
      profileId: 'profile-1',
    });
  });

  it('не запрашивает embedding-колонки у tasks и отдаёт задачи', async () => {
    const { client, selectsByTable } = createMockClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ init_data: 'x', workspace_id: 'ws-1', partial: true }));

    expect(response.status).toBe(200);

    const taskSelects = selectsByTable.get('tasks') ?? [];
    expect(taskSelects.length).toBeGreaterThan(0);

    // Главная проверка: векторные колонки не запрашиваются.
    for (const columns of taskSelects) {
      expect(columns).not.toMatch(/embedding/i);
    }

    // Список колонок остаётся явным (не select('*')) и содержит нужное доске.
    const columns = taskSelects.join(',');
    expect(columns).not.toBe('*');
    for (const required of ['id', 'workspace_id', 'title', 'column', 'assigned_to', 'sprint_id']) {
      expect(columns).toContain(required);
    }

    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.tasks).toHaveLength(1);
    expect(payload.data.tasks[0].title).toBe('Задача');
  });
});
