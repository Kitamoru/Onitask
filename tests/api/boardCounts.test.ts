import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * SUB-01 (176): счётчики «Стола» (В очереди / В работе / На проверке / Сделано)
 * считают только самостоятельные задачи.
 *
 * Проверяется поведение, а не текст исходника:
 *   * подзадача не попадает в счётчики колонок — ни в старом пути, ни в RPC;
 *   * подзадача не добавляет когнитивную нагрузку исполнителю;
 *   * запрос задач отфильтрован на уровне БД (parent_task_id IS NULL);
 *   * оба пути (старый и RPC) дают одинаковые числа на одинаковых данных.
 *
 * Основание: подзадачи исключены из вьюх метрик (миграция 140) и из колонок
 * самой доски (src/app/flowboard/page.tsx), но не были исключены из
 * агрегатов «Стола» — карточка доски показывала другие числа, чем доска.
 */

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockAuthenticateTelegramOnly = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({
  authenticateRequest: mockAuthenticateRequest,
  authenticateTelegramOnly: mockAuthenticateTelegramOnly,
}));
vi.mock('@core/supabase', () => ({
  createServerClient: mockCreateServerClient,
}));

import { POST as boardCountsPost } from '@/app/api/workspaces/board-counts/route';
import { resetBundleRpcState } from '@core/server/rpcBundle';

type QResult = { data: unknown; error: unknown };
type QueryCall = {
  table: string;
  columns: string;
  filters: Array<[string, unknown]>;
};

const TASKS_COLUMNS =
  'workspace_id, column, assigned_to, reviewer_id, cognitive_weight, is_inbox, parent_task_id';

/** Клиент Supabase: from(...).select(...) — цепочка, rpc(...) — заглушка. */
function buildClient(options: {
  rpc?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  legacy?: Record<string, QResult>;
}) {
  const calls: QueryCall[] = [];
  const rpc = vi.fn(
    options.rpc ?? (async () => ({ data: null, error: null, status: 200 })),
  );
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    let columns = '';
    const filters: Array<[string, unknown]> = [];
    chain.select = vi.fn((cols: string) => {
      columns = cols;
      return chain;
    });
    chain.eq = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.is = vi.fn((col: string, value: unknown) => {
      filters.push([col, value]);
      return chain;
    });
    chain.order = vi.fn(() => chain);
    chain.delete = vi.fn(() => chain);
    chain.then = (
      resolve: (value: QResult) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => {
      calls.push({ table, columns, filters });
      const key = `${table}:${columns}`;
      const result = options.legacy?.[key] ?? { data: [], error: null };
      return Promise.resolve(result).then(resolve, reject);
    };
    return chain;
  });
  return {
    client: { from, rpc } as unknown as ReturnType<typeof mockCreateServerClient>,
    from,
    rpc,
    calls,
  };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

/** Родитель в backlog + подзадача в backlog + родитель в done + подзадача в done. */
const LEGACY_TASKS = [
  { workspace_id: 'ws-1', column: 'backlog', assigned_to: null, reviewer_id: null, cognitive_weight: 1, is_inbox: false, parent_task_id: null },
  { workspace_id: 'ws-1', column: 'backlog', assigned_to: null, reviewer_id: null, cognitive_weight: 1, is_inbox: false, parent_task_id: 'parent-1' },
  { workspace_id: 'ws-1', column: 'done', assigned_to: null, reviewer_id: null, cognitive_weight: 1, is_inbox: false, parent_task_id: null },
  { workspace_id: 'ws-1', column: 'done', assigned_to: null, reviewer_id: null, cognitive_weight: 1, is_inbox: false, parent_task_id: 'parent-1' },
  // Подзадача в работе с весом 3: без фильтра исполнитель считался перегруженным.
  { workspace_id: 'ws-1', column: 'in_progress', assigned_to: 'w-1', reviewer_id: null, cognitive_weight: 3, is_inbox: false, parent_task_id: 'parent-1' },
];

const LEGACY = {
  'workers:workspace_id': { data: [{ workspace_id: 'ws-1' }], error: null },
  [`tasks:${TASKS_COLUMNS}`]: { data: LEGACY_TASKS, error: null },
  'workers:id, workspace_id, type, display_name': {
    data: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Я' }],
    error: null,
  },
};

/** Тот же набор строк в форме бандла (RPC-путь). */
const RPC_BUNDLE = {
  profile_id: 'profile-1',
  workspace_ids: ['ws-1'],
  tasks: LEGACY_TASKS,
  members: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Я' }],
  sprints: [],
  settings: [],
  review_backlog: [],
  stuck: [],
  orphan: [],
  escalations: [],
};

beforeEach(() => {
  resetBundleRpcState();
  delete process.env.BUNDLE_RPC_ENABLED;
  mockAuthenticateRequest.mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
  });
  mockAuthenticateTelegramOnly.mockResolvedValue({
    authenticated: true,
    telegramId: 42,
  });
});

afterEach(() => {
  delete process.env.BUNDLE_RPC_ENABLED;
});

describe('board-counts: подзадачи не попадают в счётчики «Стола»', () => {
  it('старый путь: в счётчиках только родители', async () => {
    const { client } = buildClient({ legacy: LEGACY });
    mockCreateServerClient.mockReturnValue(client);

    const response = await boardCountsPost(request({ init_data: 'x' }));
    const payload = (await response.json()) as {
      success: boolean;
      data: {
        counts: Record<string, { inQueue: number; inWork: number; onReview: number; done: number }>;
        riskData: { people: number };
      };
    };

    expect(response.status).toBe(200);
    expect(payload.data.counts['ws-1']).toEqual({
      inQueue: 1,
      inWork: 0,
      onReview: 0,
      done: 1,
    });
    // Нагрузку наследует родитель: подзадача не перегружает исполнителя.
    expect(payload.data.riskData.people).toBe(0);
  });

  it('старый путь: запрос задач отфильтрован на уровне БД', async () => {
    const { client, calls } = buildClient({ legacy: LEGACY });
    mockCreateServerClient.mockReturnValue(client);

    await boardCountsPost(request({ init_data: 'x' }));

    const tasksCall = calls.find((c) => c.table === 'tasks');
    expect(tasksCall).toBeDefined();
    expect(tasksCall!.filters).toContainEqual(['parent_task_id', null]);
  });

  it('RPC-путь: подзадачи в бандле не попадают в счётчики', async () => {
    process.env.BUNDLE_RPC_ENABLED = 'true';
    const { client } = buildClient({
      rpc: async () => ({ data: RPC_BUNDLE, error: null, status: 200 }),
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await boardCountsPost(request({ init_data: 'x' }));
    const payload = (await response.json()) as {
      data: {
        counts: Record<string, { inQueue: number; inWork: number; onReview: number; done: number }>;
        riskData: { people: number };
      };
    };

    expect(payload.data.counts['ws-1']).toEqual({
      inQueue: 1,
      inWork: 0,
      onReview: 0,
      done: 1,
    });
    expect(payload.data.riskData.people).toBe(0);
  });

  it('оба пути дают одинаковые числа на одинаковых данных', async () => {
    const legacyClient = buildClient({ legacy: LEGACY });
    mockCreateServerClient.mockReturnValue(legacyClient.client);
    const legacyRes = await boardCountsPost(request({ init_data: 'x' }));
    const legacyPayload = (await legacyRes.json()) as {
      data: { counts: Record<string, unknown> };
    };

    resetBundleRpcState();
    process.env.BUNDLE_RPC_ENABLED = 'true';
    const rpcClient = buildClient({
      rpc: async () => ({ data: RPC_BUNDLE, error: null, status: 200 }),
    });
    mockCreateServerClient.mockReturnValue(rpcClient.client);
    const rpcRes = await boardCountsPost(request({ init_data: 'x' }));
    const rpcPayload = (await rpcRes.json()) as {
      data: { counts: Record<string, unknown> };
    };

    expect(rpcPayload.data.counts).toEqual(legacyPayload.data.counts);
  });
});
