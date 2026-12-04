/**
 * POST /api/agents — повторное подключение агента после удаления.
 *
 * Регрессия: DELETE гасит воркера (workers.is_active = false), а
 * ops_ensure_worker ищет только активного и на конфликте
 * (workspace_id, source_id) делает DO NOTHING → возвращает NULL. Коннектор
 * создавался, но агент не появлялся на доске (воркер неактивен и не привязан),
 * а вторая попытка упиралась в 409 «уже подключён».
 *
 * Тест зовёт РЕАЛЬНЫЙ POST с фейковой БД: мокается только транспорт
 * (supabase-клиент, авторизация, probe), поэтому откат фикса его уронит.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/shared/mcpAuth', () => ({ getSupabaseClient: vi.fn() }));
vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
  getUserWorkspaceIds: vi.fn(),
}));
vi.mock('@core/shared/agentEndpoint', () => ({ probeAgentEndpoint: vi.fn() }));

import { POST } from '@/app/api/agents/route';
import { getSupabaseClient } from '@core/shared/mcpAuth';
import { authenticateRequest, getActiveWorkerInWorkspace } from '@core/api-auth';
import { probeAgentEndpoint } from '@core/shared/agentEndpoint';

const WS = 'ws-1';
const NAME = 'Drift';

interface DbOptions {
  /** Что вернул ops_ensure_worker (NULL = воркер остался неактивным). */
  ensuredWorkerId?: string | null;
  /** Строка, которую вернёт UPDATE workers ... RETURNING id. */
  revivedWorker?: { id: string } | null;
  reviveError?: { message: string } | null;
}

function makeDb(opts: DbOptions = {}) {
  const workerUpdates: Record<string, unknown>[] = [];
  const connectorUpdates: Record<string, unknown>[] = [];

  const resolve = (table: string, op: string, terminal: string, payload: unknown) => {
    if (table === 'agent_connectors') {
      if (op === 'select' && terminal === 'maybeSingle') return { data: null, error: null };
      if (op === 'insert') {
        return {
          data: { id: 'conn-new', worker_id: null, ...(payload as object) },
          error: null,
        };
      }
      if (op === 'update') return { data: null, error: null };
      if (op === 'select' && terminal === 'single') {
        const last = connectorUpdates[connectorUpdates.length - 1];
        return { data: { id: 'conn-new', worker_id: last?.worker_id ?? null }, error: null };
      }
    }
    if (table === 'mcp_agent_keys') return { data: null, error: null };
    if (table === 'workers' && op === 'update') {
      if (opts.reviveError) return { data: null, error: opts.reviveError };
      return { data: opts.revivedWorker ?? null, error: null };
    }
    return { data: null, error: null };
  };

  const db = {
    from(table: string) {
      const state = { op: 'select', payload: undefined as unknown };
      const chain: Record<string, unknown> = {};
      const result = (terminal: string) => resolve(table, state.op, terminal, state.payload);

      chain.select = () => chain;
      chain.insert = (payload: unknown) => {
        state.op = 'insert';
        state.payload = payload;
        return chain;
      };
      chain.update = (payload: unknown) => {
        state.op = 'update';
        state.payload = payload;
        if (table === 'workers') workerUpdates.push(payload as Record<string, unknown>);
        if (table === 'agent_connectors') connectorUpdates.push(payload as Record<string, unknown>);
        return chain;
      };
      chain.eq = () => chain;
      chain.is = () => chain;
      chain.order = () => chain;
      chain.maybeSingle = () => Promise.resolve(result('maybeSingle'));
      chain.single = () => Promise.resolve(result('single'));
      // PostgREST-билдер thenable — роут ждёт UPDATE без .single()
      chain.then = (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
        Promise.resolve(result('then')).then(onOk, onErr);

      return chain;
    },
    rpc: (fn: string) => {
      if (fn === 'agent_connector_set_secret') return Promise.resolve({ error: null });
      if (fn === 'ops_ensure_worker') {
        return Promise.resolve({ data: opts.ensuredWorkerId ?? null, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    workerUpdates,
    connectorUpdates,
  };

  return db;
}

function makeRequest(): NextRequest {
  return {
    json: async () => ({
      workspace_id: WS,
      agent_name: NAME,
      base_url: 'https://agent.example.com/v1',
      api_key: 'sk-test-key-1234567890',
    }),
    headers: new Headers(),
  } as unknown as NextRequest;
}

describe('POST /api/agents — повторное подключение после удаления', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequest).mockResolvedValue({
      authenticated: true,
      profileId: 'profile-1',
    } as never);
    vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
      id: 'admin-1',
      role: 'owner',
    } as never);
    vi.mocked(probeAgentEndpoint).mockResolvedValue({
      ok: true,
      baseUrl: 'https://agent.example.com/v1',
      suggestedModel: 'gpt-4o-mini',
    } as never);
  });

  it('воркер остался неактивным → возвращается на доску и привязывается к коннектору', async () => {
    const db = makeDb({ ensuredWorkerId: null, revivedWorker: { id: 'worker-7' } });
    vi.mocked(getSupabaseClient).mockReturnValue(db as never);

    const res = await POST(makeRequest());
    const body = (await res.json()) as { success: boolean; data: { worker_id: string | null } };

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    // Именно это и было сломано: без реанимации worker_id оставался null.
    expect(db.workerUpdates).toEqual([{ is_active: true }]);
    expect(db.connectorUpdates).toEqual([{ worker_id: 'worker-7' }]);
    expect(body.data.worker_id).toBe('worker-7');
  });

  it('обычное подключение (ops_ensure_worker нашёл воркера) — реанимация не нужна', async () => {
    const db = makeDb({ ensuredWorkerId: 'worker-3' });
    vi.mocked(getSupabaseClient).mockReturnValue(db as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(201);
    expect(db.workerUpdates).toEqual([]);
    expect(db.connectorUpdates).toEqual([{ worker_id: 'worker-3' }]);
  });

  it('воркера нет вовсе (UPDATE ничего не нашёл) → коннектор создаётся без worker_id, без 500', async () => {
    const db = makeDb({ ensuredWorkerId: null, revivedWorker: null });
    vi.mocked(getSupabaseClient).mockReturnValue(db as never);

    const res = await POST(makeRequest());
    const body = (await res.json()) as { success: boolean };

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(db.connectorUpdates).toEqual([]);
  });

  it('ошибка реанимации не роняет создание коннектора', async () => {
    const db = makeDb({
      ensuredWorkerId: null,
      reviveError: { message: 'permission denied' },
    });
    vi.mocked(getSupabaseClient).mockReturnValue(db as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(201);
    expect(db.connectorUpdates).toEqual([]);
  });
});
