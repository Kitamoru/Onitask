/**
 * Идемпотентность агентских вызовов (MCP §4.13).
 *
 * Проверяется ПОВЕДЕНИЕМ: мокается только клиент БД, реально выполняется
 * модуль lib/shared/idempotency.ts. Если проверку выключить (например, убрать
 * повтор), тест «повтор не выполняет мутацию второй раз» упадёт.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const WS = 'ws-1';
const AGENT = 'agent-1';

interface Row {
  workspace_id: string;
  agent_name: string;
  tool: string;
  idempotency_key: string;
  request_hash: string;
  status: string;
  response: unknown;
  updated_at: string;
  expires_at: string;
}

/** Мини-таблица mcp_idempotency_keys в памяти: уникальный ключ по scope. */
const table = new Map<string, Row>();

function scopeKey(scope: {
  workspaceId: string;
  agentName: string;
  tool: string;
  key: string;
}) {
  return [
    scope.workspaceId,
    scope.agentName,
    scope.tool,
    scope.key,
  ].join('|');
}

function filterRows(
  filters: Record<string, unknown>,
  mode: 'select' | 'update' | 'delete',
): Row[] {
  const rows = [...table.values()].filter((row) =>
    Object.entries(filters).every(
      ([col, value]) =>
        (row as unknown as Record<string, unknown>)[col] === value,
    ),
  );
  if (mode === 'select') return rows;
  return rows;
}

/**
 * Мок клиента БД для таблицы mcp_idempotency_keys.
 *
 * Поведение повторяет PostgREST: upsert с ignoreDuplicates при конфликте НЕ
 * меняет строку и возвращает пустой результат (клиент читает занятую строку
 * сам). update/delete применяются к строкам, подошедшим под фильтры.
 */
const fakeClient = {
  from: (tableName: string) => {
    if (tableName !== 'mcp_idempotency_keys') {
      throw new Error(`unexpected table: ${tableName}`);
    }
    const filters: Record<string, unknown> = {};
    let mode: 'select' | 'update' | 'delete' | 'upsert' = 'select';
    let payload: Partial<Row> = {};

    const self: Record<string, unknown> = {};

    const run = async () => {
      if (mode === 'upsert') {
        const row = payload as Row;
        const key = scopeKey({
          workspaceId: row.workspace_id,
          agentName: row.agent_name,
          tool: row.tool,
          key: row.idempotency_key,
        });
        if (table.has(key)) return { data: [], error: null };
        table.set(key, row);
        return { data: [{ id: key }], error: null };
      }
      if (mode === 'update') {
        const rows = filterRows(filters, 'update');
        for (const row of rows) Object.assign(row, payload);
        return { data: rows, error: null };
      }
      if (mode === 'delete') {
        const rows = filterRows(filters, 'delete');
        for (const row of rows) {
          table.delete(
            scopeKey({
              workspaceId: row.workspace_id,
              agentName: row.agent_name,
              tool: row.tool,
              key: row.idempotency_key,
            }),
          );
        }
        return { data: rows, error: null };
      }
      return { data: filterRows(filters, 'select'), error: null };
    };

    self.select = () => self;
    self.update = (values: Partial<Row>) => {
      mode = 'update';
      payload = values;
      return self;
    };
    self.delete = () => {
      mode = 'delete';
      return self;
    };
    self.upsert = (values: Partial<Row>) => {
      mode = 'upsert';
      payload = values;
      return self;
    };
    self.eq = (col: string, value: unknown) => {
      filters[col] = value;
      return self;
    };
    self.maybeSingle = async () => {
      const result = await run();
      const rows = (result.data ?? []) as Row[];
      return { data: rows[0] ?? null, error: null };
    };
    self.then = (onFulfilled: (value: unknown) => unknown) =>
      run().then(onFulfilled);

    return self;
  },
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import {
  runIdempotentTool,
  hashRequestPayload,
  canonicalJson,
  normalizeIdempotencyKey,
} from '@core/shared/idempotency';

beforeEach(() => {
  table.clear();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
});

describe('идемпотентность — повтор не выполняет мутацию заново', () => {
  it('второй вызов с тем же ключом возвращает первый результат и НЕ зовёт мутацию', async () => {
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      return { success: true, task_id: 'task-1', version: 1 };
    });

    const args = { task_id: 'task-1', title: 'X', idempotency_key: 'key-1' };

    const first = await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args,
      run,
    });
    const second = await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args,
      run,
    });

    expect(calls).toBe(1);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.result).toEqual(first.result);
  });

  it('тот же ключ с ДРУГИМИ аргументами — 409 idempotency_key_conflict', async () => {
    await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args: { title: 'A', idempotency_key: 'key-2' },
      run: async () => ({ success: true }),
    });

    await expect(
      runIdempotentTool({
        workspaceId: WS,
        agentName: AGENT,
        tool: 'create_task',
        args: { title: 'B', idempotency_key: 'key-2' },
        run: async () => ({ success: true }),
      }),
    ).rejects.toMatchObject({ code: 409, type: 'idempotency_key_conflict' });
  });

  it('ошибка выполнения освобождает ключ: повтор выполняется заново', async () => {
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return { success: true, task_id: 'task-2' };
    });

    const args = { task_id: 'task-2', idempotency_key: 'key-3' };

    await expect(
      runIdempotentTool({
        workspaceId: WS,
        agentName: AGENT,
        tool: 'create_task',
        args,
        run,
      }),
    ).rejects.toThrow('boom');

    const retry = await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args,
      run,
    });

    expect(calls).toBe(2);
    expect(retry.replayed).toBe(false);
  });

  it('бизнес-ошибка (success:false) не кэшируется: повтор уходит в домен', async () => {
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      return { success: false, error: { code: 409, type: 'x', message: 'y' } };
    });

    const args = { task_id: 'task-3', idempotency_key: 'key-4' };

    await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'update_task',
      args,
      run,
    });
    await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'update_task',
      args,
      run,
    });

    expect(calls).toBe(2);
  });

  it('без ключа вызов идёт напрямую, повтор не дедуплицируется', async () => {
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      return { success: true };
    });

    await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args: { title: 'X' },
      run,
    });
    await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args: { title: 'X' },
      run,
    });

    expect(calls).toBe(2);
  });

  it('ключ у read-only инструмента — отказ (400), а не молчаливое игнорирование', async () => {
    await expect(
      runIdempotentTool({
        workspaceId: WS,
        agentName: AGENT,
        tool: 'get_tasks_by_column',
        args: { column: 'backlog', idempotency_key: 'key-5' },
        run: async () => ({ success: true }),
      }),
    ).rejects.toMatchObject({ code: 400, type: 'invalid_params' });
  });

  it('разные инструменты одного агента не мешают друг другу', async () => {
    await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args: { title: 'A', idempotency_key: 'shared' },
      run: async () => ({ success: true, task_id: 'a' }),
    });

    const other = await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'update_task',
      args: { task_id: 'a', idempotency_key: 'shared' },
      run: async () => ({ success: true, task_id: 'b' }),
    });

    expect(other.replayed).toBe(false);
  });
});

describe('dry_run и идемпотентность', () => {
  it('dry_run не занимает и не сохраняет idempotency-ключ', async () => {
    const run = vi.fn(async () => ({
      success: true,
      dry_run: true,
      preview: { action: 'create_task' },
    }));
    const args = { title: 'X', idempotency_key: 'dry-key', dry_run: true };

    const first = await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args,
      run,
    });
    const second = await runIdempotentTool({
      workspaceId: WS,
      agentName: AGENT,
      tool: 'create_task',
      args,
      run,
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(false);
  });

  it('невалидный ключ по-прежнему отклоняется при dry_run', async () => {
    await expect(
      runIdempotentTool({
        workspaceId: WS,
        agentName: AGENT,
        tool: 'create_task',
        args: { title: 'X', idempotency_key: '   ', dry_run: true },
        run: async () => ({ success: true }),
      }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });
});

describe('канонизация нагрузки', () => {
  it('порядок ключей не влияет на хеш', async () => {
    await expect(hashRequestPayload({ a: 1, b: 2 })).resolves.toBe(
      await hashRequestPayload({ b: 2, a: 1 }),
    );
  });

  it('canonicalJson сортирует ключи и отбрасывает undefined', () => {
    expect(canonicalJson({ b: 1, a: 2, c: undefined })).toBe('{"a":2,"b":1}');
  });
});

describe('валидация ключа', () => {
  it('пустой и нестроковый ключ — invalid_params', () => {
    expect(() => normalizeIdempotencyKey('  ')).toThrow();
    expect(() => normalizeIdempotencyKey(42)).toThrow();
  });

  it('null/undefined — ключа нет', () => {
    expect(normalizeIdempotencyKey(null)).toBeNull();
    expect(normalizeIdempotencyKey(undefined)).toBeNull();
  });
});
