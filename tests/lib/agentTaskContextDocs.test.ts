/**
 * get_task_context — блок документов (Doc RAG).
 *
 * Документы — самый дорогой блок ответа (внешний embeddings-запрос + RPC +
 * чанки), поэтому с 2026-12-10 он грузится только по явному include_docs.
 * Тест проверяет поведение: без флага наружу не ходит ничего, с флагом — блок
 * собирается.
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

function buildClient() {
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
  process.env.NEURALDEEP_KEY = 'test-key';
});

afterEach(() => {
  delete process.env.NEURALDEEP_KEY;
});

describe('get_task_context — include_docs', () => {
  it('по умолчанию документы не грузятся: ни внешнего запроса, ни RPC', async () => {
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

  it('include_docs=true — блок собирается', async () => {
    const { client, rpcCalls } = buildClient();
    vi.mocked(getSupabaseClient).mockReturnValue(client as never);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const result = await call({ include_docs: true });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(rpcCalls).toEqual(['task_full_id', 'match_doc_chunks']);
    expect(result.relevant_docs).toEqual([
      { filename: 'doc.md', section: 'Раздел', content: 'текст', similarity: 0.9 },
    ]);
    fetchSpy.mockRestore();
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
