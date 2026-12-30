/**
 * Квота: два независимых счётчика (work / board, миграция 160).
 *
 * Проверяется РЕАЛЬНЫЙ mcpAuth (checkAndDecrementQuota / readAgentQuota) поверх
 * мокнутого клиента БД: что уходит в RPC (p_kind, p_cost) и что агент получает
 * при исчерпании именно своего счётчика. Ошибка списания не должна прятаться в
 * «общей» квоте — иначе досковые операции снова съедали бы рабочий лимит.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const WS = 'ws-1';

const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
let rpcResponse: { data: unknown; error: unknown } = { data: null, error: null };

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return rpcResponse;
    },
  }),
}));

import {
  checkAndDecrementQuota,
  readAgentQuota,
} from '@core/shared/mcpAuth';

const snapshot = (over: Record<string, unknown> = {}) => ({
  success: true,
  kind: 'work',
  used: 21,
  max: 300,
  remaining: 279,
  resets_at: '2026-12-11T00:00:00+00:00',
  work: { used: 21, max: 300, remaining: 279 },
  board: { used: 160, max: 500, remaining: 340 },
  ...over,
});

beforeEach(() => {
  rpcCalls.length = 0;
  rpcResponse = { data: snapshot(), error: null };
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role';
});

describe('квота — работа и доска', () => {
  it('kind уходит в RPC вместе с нулевой стоимостью чтения', async () => {
    await checkAndDecrementQuota(WS, 'agent-1', 'board');

    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].name).toBe('check_and_decrement_quota');
    expect(rpcCalls[0].args).toMatchObject({
      p_workspace_id: WS,
      p_agent_name: 'agent-1',
      p_cost: 0,
      p_kind: 'board',
    });
  });

  it('по умолчанию считается рабочий счётчик', async () => {
    await checkAndDecrementQuota(WS, 'agent-1');

    expect(rpcCalls[0].args.p_kind).toBe('work');
  });

  it('read-only чтение возвращает оба счётчика и время сброса', async () => {
    const result = await readAgentQuota(WS, 'agent-1', 'work');

    expect(result.work).toEqual({ used: 21, max: 300, remaining: 279 });
    expect(result.board).toEqual({ used: 160, max: 500, remaining: 340 });
    expect(result.resets_at).toBe('2026-12-11T00:00:00+00:00');
  });

  it('исчерпанный счётчик отклоняет мутацию и называет свой вид', async () => {
    rpcResponse = {
      data: snapshot({
        success: false,
        kind: 'board',
        used: 500,
        max: 500,
        remaining: 0,
        board: { used: 500, max: 500, remaining: 0 },
      }),
      error: null,
    };

    await expect(checkAndDecrementQuota(WS, 'agent-1', 'board')).rejects.toMatchObject(
      {
        code: 422,
        type: 'quota_exceeded',
        retryable: false,
        data: {
          used: 500,
          max: 500,
          remaining: 0,
          resets_at: '2026-12-11T00:00:00+00:00',
          kind: 'board',
        },
      },
    );
    await expect(
      checkAndDecrementQuota(WS, 'agent-1', 'board'),
    ).rejects.toThrow(/board operations/);
  });

  it('work-квота тоже отдаёт структурированные поля счётчика', async () => {
    rpcResponse = {
      data: snapshot({
        success: false,
        kind: 'work',
        used: 300,
        max: 300,
        remaining: 0,
        work: { used: 300, max: 300, remaining: 0 },
      }),
      error: null,
    };

    await expect(checkAndDecrementQuota(WS, 'agent-1', 'work')).rejects.toMatchObject({
      code: 422,
      type: 'quota_exceeded',
      retryable: false,
      data: {
        used: 300,
        max: 300,
        remaining: 0,
        resets_at: '2026-12-11T00:00:00+00:00',
        kind: 'work',
      },
    });
  });

  it('сбой RPC — 500, а не молчаливое разрешение мутации', async () => {
    rpcResponse = { data: null, error: { message: 'boom' } };

    await expect(checkAndDecrementQuota(WS, 'agent-1')).rejects.toMatchObject({
      code: 500,
      type: 'internal_error',
    });
  });
});
