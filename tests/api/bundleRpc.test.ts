import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Тесты нового пути чтения (шаг 2 техплана нагрузки): RPC-бандл за флагом
 * BUNDLE_RPC_ENABLED.
 *
 * Проверяется поведение, а не текст исходника:
 *   * успешный вызов RPC → ответ роута собирается как прежде;
 *   * список досок берётся из ответа RPC, membership-запрос в роуте НЕ делается;
 *   * ошибка 403 (нет GRANT EXECUTE) → один откат на старый путь;
 *   * 3 ошибки подряд → degraded: старый тяжёлый путь не выполняется.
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
// Реальное обогащение из бандла оставляем (проверяем форму ответа), только
// сетевое обогащение старого пути подменяем.
vi.mock('@core/taskEnrichment', async () => {
  const actual = await vi.importActual<typeof import('@core/taskEnrichment')>(
    '@core/taskEnrichment',
  );
  return {
    ...actual,
    enrichTaskRowsBatch: vi.fn(async (rows: unknown[]) => rows),
  };
});

import { POST as boardCountsPost } from '@/app/api/workspaces/board-counts/route';
import { POST as myDataPost } from '@/app/api/workspaces/my-data/route';
import { POST as attentionQueuePost } from '@/app/api/attention/queue/route';
import { resetBundleRpcState } from '@core/server/rpcBundle';

type QResult = { data: unknown; error: unknown };

/** Клиент Supabase: from(...).select(...) → цепочка, rpc(...) → заготовка. */
function buildClient(options: {
  rpc?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  legacy?: Record<string, QResult>;
}) {
  const rpc = vi.fn(options.rpc ?? (async () => ({ data: null, error: null, status: 200 })));
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    let columns = '';
    chain.select = vi.fn((cols: string) => {
      columns = cols;
      return chain;
    });
    chain.eq = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.order = vi.fn(() => chain);
    chain.delete = vi.fn(() => chain);
    chain.then = (
      resolve: (value: QResult) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => {
      const key = `${table}:${columns}`;
      const result = options.legacy?.[key] ?? { data: [], error: null };
      return Promise.resolve(result).then(resolve, reject);
    };
    return chain;
  });
  return { client: { from, rpc } as unknown as ReturnType<typeof mockCreateServerClient>, from, rpc };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

const CORE_BUNDLE = {
  profile_id: 'profile-1',
  workspace_ids: ['ws-1'],
  membership_workspace_ids: ['ws-1'],
  metrics_workspace_id: 'ws-1',
  user_workers: [
    { id: 'w-me', workspace_id: 'ws-1', source_id: 'profile-1', type: 'human', is_active: true },
  ],
  workers: [
    {
      id: 'w-me',
      workspace_id: 'ws-1',
      source_id: 'profile-1',
      type: 'human',
      display_name: 'Я',
      role: 'member',
      is_active: true,
    },
  ],
  workspaces: [{ id: 'ws-1', name: 'Onitask', slug: 'onit', task_prefix: 'ONIT' }],
  sprints: [],
  settings: [
    {
      workspace_id: 'ws-1',
      story_points_config: { enabled: false },
      flow_config: null,
      enable_cognitive_budget: true,
      velocity_window_days: 14,
    },
  ],
  statuses: [{ id: 'profile-1', status: 'busy' }],
  tasks: [
    {
      id: 'task-1',
      workspace_id: 'ws-1',
      task_number: 41,
      title: 'Задача',
      column: 'in_progress',
      assigned_to: 'w-me',
      created_by: 'w-me',
      created_by_name: 'Я',
      assigned_to_name: 'Я',
      workspace_prefix: 'ONIT',
      workspace_name: 'Onitask',
      story_points: 3,
      waits_for_agent: false,
      parent_task_id: null,
      subtask_index: null,
      parent_task_number: null,
    },
  ],
  enrichments: [{ task_id: 'task-1', story_points: 3 }],
  rework: [],
  waiting_agent_task_ids: [],
  truncated: false,
  truncated_count: 0,
};

const METRICS_BUNDLE = {
  profile_id: 'profile-1',
  metrics_workspace_id: 'ws-1',
  sources: {
    review_backlog: [],
    stuck: [],
    orphan: [],
    escalations: [],
    waiting_agent: [],
  },
  truncated: false,
  truncated_count: 0,
};

const BOARD_COUNTS_BUNDLE = {
  profile_id: 'profile-1',
  workspace_ids: ['ws-1'],
  tasks: [
    {
      workspace_id: 'ws-1',
      column: 'in_progress',
      assigned_to: 'w-me',
      reviewer_id: null,
      cognitive_weight: 2,
      is_inbox: false,
    },
  ],
  members: [
    { id: 'w-me', workspace_id: 'ws-1', type: 'human', display_name: 'Я' },
  ],
  sprints: [],
  settings: [{ workspace_id: 'ws-1', enable_cognitive_budget: true }],
  review_backlog: [],
  stuck: [],
  orphan: [],
  escalations: [],
  truncated: false,
  truncated_count: 0,
};

const ATTENTION_BUNDLE = {
  profile_id: 'profile-1',
  workspace_ids: ['ws-1'],
  sources: {
    review: [
      {
        id: 't-1',
        title: 'Моя задача',
        workspace_id: 'ws-1',
        reviewer_id: 'w-me',
        assigned_to: 'w-me',
        task_number: 41,
        moved_to_column_at: '2026-12-11T10:00:00.000Z',
      },
    ],
    escalations: [],
    orphan: [],
    overload: [],
    failed: [],
    workers: [
      {
        id: 'w-me',
        workspace_id: 'ws-1',
        type: 'human',
        display_name: 'Я',
        source_id: 'profile-1',
        role: 'member',
      },
    ],
    state: [],
    waiting_agent: [],
    tasks: [
      {
        id: 't-1',
        title: 'Моя задача',
        task_number: 41,
        workspace_id: 'ws-1',
        created_by: 'w-me',
        assigned_to: 'w-me',
        reviewer_id: 'w-me',
      },
    ],
  },
  workspaces: [{ id: 'ws-1', task_prefix: 'ONIT' }],
  truncated: false,
  truncated_count: 0,
};

/** Ошибка RPC класса A: нет прав на выполнение функции (403). */
const PERMISSION_ERROR = {
  data: null,
  error: { code: '42501', message: 'permission denied for function' },
  status: 403,
};

describe('RPC-бандл (шаг 2): флаг, fallback, degraded', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBundleRpcState();
    process.env.BUNDLE_RPC_ENABLED = 'true';
    mockAuthenticateRequest.mockResolvedValue({
      authenticated: true,
      profileId: 'profile-1',
      displayName: 'Tester',
    });
    mockAuthenticateTelegramOnly.mockResolvedValue({
      authenticated: true,
      telegramId: 42,
      telegramUser: { id: '42' },
    });
  });

  afterEach(() => {
    delete process.env.BUNDLE_RPC_ENABLED;
    resetBundleRpcState();
  });

  it('выключенный флаг → старый путь, RPC не вызывается', async () => {
    delete process.env.BUNDLE_RPC_ENABLED;
    const { client, rpc, from } = buildClient({
      legacy: { 'workers:workspace_id': { data: [{ workspace_id: 'ws-1' }], error: null } },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await boardCountsPost(request({ init_data: 'x' }));

    expect(response.status).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
    expect(from).toHaveBeenCalled();
  });

  it('board-counts: успешный RPC → ответ как раньше, membership-запроса нет', async () => {
    const { client, rpc, from } = buildClient({
      rpc: async (name: string) => {
        expect(name).toBe('get_board_counts_bundle');
        return { data: BOARD_COUNTS_BUNDLE, error: null, status: 200 };
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await boardCountsPost(request({ init_data: 'x' }));
    const payload = (await response.json()) as {
      success: boolean;
      data: { counts: Record<string, { inWork: number }> };
    };

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(payload.data.counts['ws-1']).toEqual({ inQueue: 0, inWork: 1, onReview: 0, done: 0 });
    // Список досок взят из ответа функции — отдельного запроса к workers нет.
    expect(from).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith(
      'get_board_counts_bundle',
      expect.objectContaining({ p_telegram_id: 42, p_workspace_ids: null }),
    );
  });

  it('my-data: успешный RPC → доска собирается как раньше, membership-запроса нет', async () => {
    const { client, rpc, from } = buildClient({
      rpc: async (name: string) =>
        name === 'get_workspace_core'
          ? { data: CORE_BUNDLE, error: null, status: 200 }
          : { data: METRICS_BUNDLE, error: null, status: 200 },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await myDataPost(request({ init_data: 'x' }));
    const payload = (await response.json()) as {
      success: boolean;
      data: {
        tasks: Array<{ full_id: string; story_points: number | null; title: string }>;
        allWorkspaceWorkers: Array<{ user_status: string | null }>;
        metrics: unknown;
      };
    };

    expect(response.status).toBe(200);
    expect(payload.data.tasks).toHaveLength(1);
    expect(payload.data.tasks[0].full_id).toBe('ONIT-41');
    expect(payload.data.tasks[0].story_points).toBe(3);
    expect(payload.data.allWorkspaceWorkers[0].user_status).toBe('busy');
    expect(payload.data.metrics).toBeTruthy();
    expect(from).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith(
      'get_workspace_core',
      expect.objectContaining({ p_telegram_id: 42 }),
    );
  });

  it('my-data: чужая доска → 404 после ответа функции', async () => {
    const { client, from } = buildClient({
      rpc: async (name: string) =>
        name === 'get_workspace_core'
          ? { data: { ...CORE_BUNDLE, workspace_ids: [] }, error: null, status: 200 }
          : { data: METRICS_BUNDLE, error: null, status: 200 },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await myDataPost(
      request({ init_data: 'x', workspace_id: 'ws-foreign', partial: true }),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'workspace_not_found' });
    expect(from).not.toHaveBeenCalled();
  });

  it('attention/queue: успешный RPC → очередь собирается как раньше', async () => {
    const { client, rpc, from } = buildClient({
      rpc: async () => ({ data: ATTENTION_BUNDLE, error: null, status: 200 }),
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await attentionQueuePost(
      request({ init_data: 'x', scope: 'all', filter: 'all', limit: 20 }),
    );
    const payload = (await response.json()) as {
      success: boolean;
      data: { counters: { all: number }; items: Array<{ full_id: string }> };
    };

    expect(response.status).toBe(200);
    expect(payload.data.counters.all).toBe(1);
    expect(payload.data.items[0].full_id).toBe('ONIT-41');
    expect(from).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith(
      'get_attention_bundle',
      expect.objectContaining({ p_telegram_id: 42, p_workspace_ids: null }),
    );
  });

  it('attention/queue: источник stopped из бандла даёт карточку «Остановлено»', async () => {
    const bundle = {
      ...ATTENTION_BUNDLE,
      sources: {
        ...ATTENTION_BUNDLE.sources,
        stopped: [
          {
            task_id: 't-2',
            workspace_id: 'ws-1',
            title: 'Остановленная задача',
            task_number: 42,
            moved_to_column_at: '2026-12-11T09:00:00.000Z',
            stopped_at: '2026-12-11T10:00:00.000Z',
            stopped_by_name: 'Я',
            stop_reason: 'стоп',
            execution_id: 'exec-2',
            agent_name: 'Onitask',
            resume_agent_name: 'Onitask',
            resume_available: true,
          },
        ],
        tasks: [
          ...ATTENTION_BUNDLE.sources.tasks,
          {
            id: 't-2',
            title: 'Остановленная задача',
            task_number: 42,
            workspace_id: 'ws-1',
            created_by: 'w-me',
            assigned_to: null,
            reviewer_id: null,
          },
        ],
      },
    };
    const { client } = buildClient({
      rpc: async () => ({ data: bundle, error: null, status: 200 }),
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await attentionQueuePost(
      request({ init_data: 'x', scope: 'all', filter: 'all', limit: 20 }),
    );
    const payload = (await response.json()) as {
      success: boolean;
      data: { items: Array<{ kind: string; ref_id: string; resume_available?: boolean }> };
    };

    expect(response.status).toBe(200);
    const stopped = payload.data.items.find((item) => item.kind === 'stopped');
    expect(stopped).toMatchObject({
      ref_id: 'exec-2',
      resume_available: true,
    });
  });

  it('ошибка 403 → один откат на старый путь', async () => {
    const { client, from } = buildClient({
      rpc: async () => PERMISSION_ERROR,
      legacy: {
        'workers:workspace_id': { data: [{ workspace_id: 'ws-1' }], error: null },
        'tasks:workspace_id, column, assigned_to, reviewer_id, cognitive_weight, is_inbox': {
          data: [],
          error: null,
        },
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await boardCountsPost(request({ init_data: 'x' }));
    const payload = (await response.json()) as { success: boolean };

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    // Старый путь выполнен (membership-запрос к workers ушёл в БД).
    expect(from).toHaveBeenCalled();
  });

  it('три ошибки подряд → breaker открыт: 503 без данных, старый путь не выполняется', async () => {
    const { client, from } = buildClient({
      rpc: async () => PERMISSION_ERROR,
      legacy: {
        'workers:workspace_id': { data: [{ workspace_id: 'ws-1' }], error: null },
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    // Первая и вторая ошибки — откат на старый путь.
    const first = await boardCountsPost(request({ init_data: 'x' }));
    expect(first.status).toBe(200);
    const second = await boardCountsPost(request({ init_data: 'x' }));
    expect(second.status).toBe(200);

    from.mockClear();

    // Третья ошибка открывает breaker: старый путь НЕ выполняется, а ответ —
    // 503 без данных (пустые счётчики с кодом 200 затерели бы прежние).
    const third = await boardCountsPost(request({ init_data: 'x' }));
    const payload = (await third.json()) as {
      success: boolean;
      error?: string;
      degraded?: boolean;
      data?: unknown;
    };

    expect(third.status).toBe(503);
    expect(payload.success).toBe(false);
    expect(payload.error).toBe('board_unavailable');
    expect(payload.degraded).toBe(true);
    // Пустых счётчиков в теле нет — клиент не примет их за «счётчиков нет».
    expect(payload.data).toBeUndefined();
    expect(from).not.toHaveBeenCalled();
  });

  it('ошибка 57014 → откат на старый путь, а НЕ мгновенный 503 (регресс блэкаута)', async () => {
    // Раньше первая ошибка класса B открывала окно degraded на 60 с: все
    // чтения доски отдавали 503 целую минуту при живой БД (ФАКТ в логах
    // Production 20.12: 21:33 — один 57014 → 503 на my-data и attention/queue,
    // соседние запросы при этом отвечали 200 за 40-140 мс). Теперь первая
    // ошибка — откат на старый путь; breaker открывается после трёх подряд.
    const { client, from } = buildClient({
      rpc: async () => ({
        data: null,
        error: { code: '57014', message: 'canceling statement due to statement timeout' },
        status: 500,
      }),
      legacy: {
        'workers:workspace_id': { data: [{ workspace_id: 'ws-1' }], error: null },
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await boardCountsPost(request({ init_data: 'x' }));

    expect(response.status).toBe(200);
    // Старый путь выполнен — владелец видит обычный ответ, а не 503.
    expect(from).toHaveBeenCalled();
  });

  it('три 57014 подряд → breaker открыт: 503 без данных', async () => {
    const { client, from } = buildClient({
      rpc: async () => ({
        data: null,
        error: { code: '57014', message: 'canceling statement due to statement timeout' },
        status: 500,
      }),
      legacy: {
        'workers:workspace_id': { data: [{ workspace_id: 'ws-1' }], error: null },
      },
    });
    mockCreateServerClient.mockReturnValue(client);

    await boardCountsPost(request({ init_data: 'x' }));
    await boardCountsPost(request({ init_data: 'x' }));
    from.mockClear();

    const third = await boardCountsPost(request({ init_data: 'x' }));
    const payload = (await third.json()) as {
      success: boolean;
      error?: string;
      degraded?: boolean;
      data?: unknown;
    };

    expect(third.status).toBe(503);
    expect(payload.success).toBe(false);
    expect(payload.error).toBe('board_unavailable');
    expect(payload.degraded).toBe(true);
    // Пустых счётчиков в теле нет — клиент не примет их за «счётчиков нет».
    expect(payload.data).toBeUndefined();
    expect(from).not.toHaveBeenCalled();
  });

  it('my-data: 57014 → откат на старый путь, а не мгновенный 503', async () => {
    const { client, from } = buildClient({
      rpc: async () => ({
        data: null,
        error: { code: '57014', message: 'canceling statement due to statement timeout' },
        status: 500,
      }),
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await myDataPost(request({ init_data: 'x', partial: true }));

    expect(response.status).toBe(200);
    // Старый путь выполнен: таймаут одного запроса не превращает доску в 503.
    expect(from).toHaveBeenCalled();
  });

  it('attention/queue: 57014 → откат на старый путь, а не мгновенный 503', async () => {
    const { client, from } = buildClient({
      rpc: async () => ({
        data: null,
        error: { code: '57014', message: 'canceling statement due to statement timeout' },
        status: 500,
      }),
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await attentionQueuePost(
      request({ init_data: 'x', scope: 'all', filter: 'all', limit: 20 }),
    );

    expect(response.status).toBe(200);
    // Старый путь выполнен — очередь не превращается в 503 из-за одного таймаута.
    expect(from).toHaveBeenCalled();
  });

  it('my-data: метрики не пришли (57014) → 200 с меткой degraded и metrics=null', async () => {
    const { client } = buildClient({
      rpc: async (name: string) =>
        name === 'get_workspace_core'
          ? { data: CORE_BUNDLE, error: null, status: 200 }
          : {
              data: null,
              error: { code: '57014', message: 'canceling statement due to statement timeout' },
              status: 500,
            },
    });
    mockCreateServerClient.mockReturnValue(client);

    const response = await myDataPost(request({ init_data: 'x' }));
    const payload = (await response.json()) as {
      success: boolean;
      degraded?: boolean;
      metrics_degraded?: boolean;
      data: { tasks: unknown[]; metrics: unknown };
    };

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    // Доска пришла, метрики — нет: потеря помечена, а не спрятана.
    expect(payload.data.tasks).toHaveLength(1);
    expect(payload.data.metrics).toBeNull();
    expect(payload.metrics_degraded).toBe(true);
    // Ответ НЕ помечен degraded: данные доски пришли, потеряна только метрика —
    // клиент такой ответ применяет.
    expect(payload.degraded).toBeUndefined();
  });
});
