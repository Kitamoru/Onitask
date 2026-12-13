import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({ authenticateRequest: mockAuthenticateRequest }));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { POST } from '@/app/api/attention/queue/route';

/**
 * Контракт роута очереди с реальной схемой.
 *
 * Баг, который этот тест ловит: вьюхи pending_escalations и orphan_blockers
 * не содержат колонки task_number, а роут запросил её в select. PostgREST
 * отвечает ошибкой, роут отдаёт 500, и виджет «Требует внимания» молча
 * показывает 0 — без единого сигнала в очереди.
 *
 * Поэтому схема вьюх берётся из supabase/migrations, а подмена клиента
 * повторяет поведение PostgREST: неизвестная колонка → ошибка запроса.
 */

const REPO_ROOT = resolve(__dirname, '../../..');

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function extractColumnName(part: string): string {
  const trimmed = part.trim();
  const asMatch = /\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*$/i.exec(trimmed);
  if (asMatch) return asMatch[1].toLowerCase();
  const identMatch = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*$/.exec(trimmed);
  return identMatch ? identMatch[1].toLowerCase() : '';
}

function parseSelectColumns(sql: string, from: number): string[] {
  let depth = 0;
  let i = from;
  let end = -1;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && /^[Ff][Rr][Oo][Mm]\s/.test(sql.slice(i, i + 6))) {
      end = i;
      break;
    }
    i++;
  }
  if (end < 0) return [];
  return splitTopLevel(sql.slice(from, end))
    .map(extractColumnName)
    .filter((name) => name.length > 0);
}

/** Колонки всех вьюх из миграций. Позднее определение выигрывает. */
function loadViewColumns(): Map<string, Set<string>> {
  const dir = join(REPO_ROOT, 'supabase', 'migrations');
  const views = new Map<string, Set<string>>();
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(dir, file), 'utf8');
    const re = /CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+(?:public\.)"?([A-Za-z_][A-Za-z0-9_]*)"?\s+AS\b/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(sql)) !== null) {
      const columns = parseSelectColumns(sql, match.index + match[0].length);
      if (columns.length) views.set(match[1].toLowerCase(), new Set(columns));
    }
  }
  return views;
}

const VIEW_COLUMNS = loadViewColumns();

/** Ответ подмены на select: неизвестная колонка во вьюхе → ошибка. */
function resolveSelect(table: string, columns: string[]): {
  data: unknown[];
  error: { message: string } | null;
} {
  const known = VIEW_COLUMNS.get(table.toLowerCase());
  if (!known) return { data: [], error: null };
  for (const column of columns) {
    if (!known.has(column.toLowerCase())) {
      return {
        data: [],
        error: {
          message: `Could not find the column '${column}' in schema cache`,
        },
      };
    }
  }
  return { data: [], error: null };
}

function makeClient() {
  const selects: Array<{ table: string; columns: string[] }> = [];

  const from = vi.fn((table: string) => {
    let requested: string[] = [];
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn((columns: string) => {
      requested = columns.split(',').map((column) => column.trim());
      selects.push({ table, columns: requested });
      return chain;
    });
    chain.eq = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.delete = vi.fn(() => chain);
    chain.then = (resolveValue: (value: unknown) => unknown) =>
      Promise.resolve(resolveValue(resolveSelect(table, requested)));
    return chain;
  });

  return { client: { from }, selects };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthenticateRequest.mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
  });
});

describe('POST /api/attention/queue — контракт со схемой', () => {
  it('очередь отдаёт 200: все выборки совпадают с колонками вьюх', async () => {
    const { client } = makeClient();
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(
      request({ init_data: 'x', scope: 'all', filter: 'all', limit: 20 }),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      success: boolean;
      data: { counters: { all: number } };
    };
    expect(payload.success).toBe(true);
    expect(payload.data.counters.all).toBe(0);
  });

  it('подмена отвергает колонку, которой нет во вьюхе', () => {
    expect(resolveSelect('pending_escalations', ['id', 'assigned_agent']).error).toBeNull();
    expect(resolveSelect('pending_escalations', ['id', 'task_number']).error).toBeTruthy();
    expect(resolveSelect('orphan_blockers', ['id', 'assignee_name']).error).toBeNull();
    expect(resolveSelect('orphan_blockers', ['id', 'task_number']).error).toBeTruthy();
  });

  it('вьюхи очереди не содержат task_number — номера задач берутся из tasks', () => {
    expect(VIEW_COLUMNS.get('pending_escalations')).toBeDefined();
    expect(VIEW_COLUMNS.get('pending_escalations')?.has('task_number')).toBe(false);
    expect(VIEW_COLUMNS.get('orphan_blockers')?.has('task_number')).toBe(false);
    expect(VIEW_COLUMNS.get('waiting_agent_tasks')?.has('agent_name')).toBe(true);
  });
});
