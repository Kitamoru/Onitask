/**
 * get_task_context — блок документов (Doc RAG).
 *
 * Документы — самый дорогой блок ответа, поэтому с 2026-12-10 он грузится только
 * по явному include_docs, а сам RAG (эмбеддинг, гейты, поиск чанков) живёт в
 * Edge-функции doc-rag (ONIT-98). Тест проверяет поведение роута: без флага
 * наружу не ходит ничего, с флагом — один вызов Edge и не больше двух чанков.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const WS = 'ws-1';

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: vi.fn(),
  getAgentEventsForTask: vi.fn(async () => []),
  getTaskColumnHistory: vi.fn(async () => []),
  getTaskSubgraph: vi.fn(async () => null),
}));

import { getTaskContext } from '@core/domain/agent/getTaskContext';
import { getSupabaseClient } from '@core/shared/mcpAuth';

type Row = Record<string, unknown>;

function buildClient(enrichmentRow: Row | null = {
  workspace_id: WS,
  task_id: 'task-1',
  ai_hint: 'График дежурств: ревьюер вернул из-за формата — исправь до сдачи',
  hint_sources: [{ kind: 'comment', comment_id: 'c1', source: 'review' }],
  enriched_at: '2027-01-01T10:00:00Z',
}) {
  const rpcCalls: string[] = [];
  const client = {
    from: (table: string) => {
      const filters: Array<(row: Row) => boolean> = [];
      const self: Record<string, unknown> = {};
      const rows = (): Row[] => {
        if (table === 'tasks') {
          return [
            {
              id: 'task-1',
              workspace_id: WS,
              title: 'Agent task',
              description: 'описание',
              column: 'backlog',
              version: 1,
            },
          ];
        }
        if (table === 'task_enrichments') {
          return enrichmentRow ? [enrichmentRow] : [];
        }
        if (table === 'workspace_settings') {
          return [
            {
              workspace_id: WS,
              data_sharing_level: 'full',
              doc_kb_config: { enabled: true },
              workspace_context: 'контекст доски',
            },
          ];
        }
        return [];
      };
      self.select = () => self;
      self.eq = (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return self;
      };
      self.order = () => self;
      self.limit = () => self;
      self.maybeSingle = async () => ({
        data: rows().filter((row) => filters.every((f) => f(row)))[0] ?? null,
        error: null,
      });
      self.then = (
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) =>
        Promise.resolve({
          data: rows().filter((row) => filters.every((f) => f(row))),
          error: null,
        }).then(onFulfilled, onRejected);
      return self;
    },
    rpc: async (name: string) => {
      rpcCalls.push(name);
      if (name === 'task_full_id') {
        return { data: 'ONIT-39', error: null };
      }
      return {
        data: [
          {
            filename: 'doc.md',
            meta_headers: { h2: 'Раздел' },
            content: 'текст',
            similarity: 0.9,
          },
        ],
        error: null,
      };
    },
  };
  return { client, rpcCalls };
}

const key = {
  workspaceId: WS,
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyAgentName: 'agent-1',
  keyOwnerWorkerId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' as string | null,
  keyOwnerRole: 'owner' as string | null,
};

const call = async (over: Record<string, unknown> = {}) => {
  const result = await getTaskContext({
    key,
    agentName: 'agent-1',
    task_id: 'task-1',
    ...over,
  } as never);
  if (!result.success) throw new Error('expected a successful context');
  return result;
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role';
});

afterEach(() => {
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe('get_task_context — include_docs', () => {
  it('по умолчанию документы не грузятся: ни вызова Edge, ни RPC поиска', async () => {
    const { client, rpcCalls } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await call();

    expect(result.relevant_docs).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    // task_full_id — дешёвый локальный RPC, а match_doc_chunks быть не должно.
    expect(rpcCalls).toEqual(['task_full_id']);
    fetchSpy.mockRestore();
  });

  it('include_docs=true — один вызов Edge-функции и чанки из её ответа', async () => {
    const { client, rpcCalls } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          docs: [
            { filename: 'doc.md', section: 'Раздел', content: 'текст', similarity: 0.9 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const result = await call({ include_docs: true });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:54321/functions/v1/doc-rag');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer service-role',
    );
    expect(JSON.parse(init.body as string)).toEqual({
      workspace_id: WS,
      task_id: 'task-1',
    });
    // Поиск чанков уехал в Edge: роут сам match_doc_chunks не зовёт.
    expect(rpcCalls).toEqual(['task_full_id']);
    expect(result.relevant_docs).toEqual([
      { filename: 'doc.md', section: 'Раздел', content: 'текст', similarity: 0.9 },
    ]);
    fetchSpy.mockRestore();
  });

  it('не больше двух чанков, даже если Edge вернул больше', async () => {
    const { client } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);
    const doc = (n: number) => ({
      filename: `doc-${n}.md`,
      section: '',
      content: 'x',
      similarity: 0.5,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ docs: [doc(1), doc(2), doc(3)] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await call({ include_docs: true });

    expect(result.relevant_docs).toHaveLength(2);
    fetchSpy.mockRestore();
  });

  it('сбой Edge деградирует в null, контекст не падает', async () => {
    const { client } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('boom', { status: 500 }));

    const result = await call({ include_docs: true });

    expect(result.success).toBe(true);
    expect(result.relevant_docs).toBeNull();
    fetchSpy.mockRestore();
  });
});

describe('get_task_context — ai_hint (v2)', () => {
  it('возвращает ai_hint, hint_sources и enriched_at из task_enrichments', async () => {
    const { client } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);

    const result = await call();

    expect(result.task.ai_hint).toContain('График дежурств');
    expect(result.task.hint_sources).toEqual([
      { kind: 'comment', comment_id: 'c1', source: 'review' },
    ]);
    expect(result.task.enriched_at).toBe('2027-01-01T10:00:00Z');
  });

  it('при отсутствии строки task_enrichments — ai_hint=null, hint_sources=[], enriched_at=null', async () => {
    const { client } = buildClient(null);
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);

    const result = await call();

    expect(result.task.ai_hint).toBeNull();
    expect(result.task.hint_sources).toEqual([]);
    expect(result.task.enriched_at).toBeNull();
  });
});

describe('get_task_context — full_id', () => {
  it('full_id приходит из task_full_id, а не из колонки tasks', async () => {
    const { client } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);

    const result = await call();

    // В строке tasks колонки full_id нет — раньше здесь было ''.
    expect(result.task.full_id).toBe('ONIT-39');
  });

  it('сбой task_full_id не роняет контекст: full_id = ""', async () => {
    const { client } = buildClient();
    client.rpc = (async () => ({
      data: null,
      error: { message: 'boom' },
    })) as never;
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);

    const result = await call();

    expect(result.success).toBe(true);
    expect(result.task.full_id).toBe('');
  });
});
