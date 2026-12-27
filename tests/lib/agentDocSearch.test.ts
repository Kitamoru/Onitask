import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockGetSupabaseClient = vi.hoisted(() => vi.fn());

vi.mock('@core/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: mockGetSupabaseClient };
});

import { searchDocs } from '@core/domain/agent/searchDocs';
import { getDoc } from '@core/domain/agent/getDoc';

const KEY = {
  workspaceId: 'ws-1',
  agentName: 'TestAgent',
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyAgentName: 'TestAgent',
  keyOwnerWorkerId: 'w-1',
  keyOwnerRole: 'member',
};

function chain(result: unknown, terminal: 'maybeSingle' | 'range') {
  const c: Record<string, any> = {};
  c.select = vi.fn(() => c);
  c.eq = vi.fn(() => c);
  c.order = vi.fn(() => c);
  c.maybeSingle = vi.fn(async () => result);
  c.range = vi.fn(async () => result);
  return c;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('searchDocs: MCP-поиск по документам', () => {
  it('вызывает RPC с workspace из ключа и маппит результат', async () => {
    const rpc = vi.fn(async () => ({
      data: [
        {
          chunk_id: 'c-1',
          document_id: 'd-1',
          filename: 'guide.md',
          doc_title: 'Гайд',
          section: 'Релиз',
          content: 'Как выпускать релизы: шаги и проверки',
          score: 0.42,
          channels: ['fts', 'trgm'],
        },
      ],
      error: null,
    }));
    mockGetSupabaseClient.mockReturnValue({ rpc });

    const result = await searchDocs({ key: KEY, query: 'релиз', limit: 50 });

    expect(rpc).toHaveBeenCalledWith('search_doc_chunks', {
      p_workspace_id: 'ws-1',
      p_query: 'релиз',
      p_match_count: 20,
      p_query_embedding: null,
      p_min_similarity: 0.68,
      p_document_id: null,
    });
    expect(result.items).toEqual([
      {
        chunk_id: 'c-1',
        document_id: 'd-1',
        filename: 'guide.md',
        title: 'Гайд',
        section: 'Релиз',
        snippet: 'Как выпускать релизы: шаги и проверки',
        score: 0.42,
        source: 'hybrid',
      },
    ]);
    expect(result.total).toBe(1);
  });

  it('пустой запрос не ходит в БД', async () => {
    const rpc = vi.fn();
    mockGetSupabaseClient.mockReturnValue({ rpc });
    const result = await searchDocs({ key: KEY, query: '   ' });
    expect(result).toEqual({ success: true, items: [], total: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('ошибка RPC превращается в internal_error', async () => {
    mockGetSupabaseClient.mockReturnValue({
      rpc: vi.fn(async () => ({ data: null, error: { message: 'boom' } })),
    });
    await expect(searchDocs({ key: KEY, query: 'x' })).rejects.toMatchObject({
      type: 'internal_error',
    });
  });
});

describe('getDoc: чтение документа частями', () => {
  it('возвращает документ и страницу чанков с next_cursor', async () => {
    const docChain = chain(
      {
        data: {
          id: 'd-1',
          filename: 'guide.md',
          title: 'Гайд',
          description: 'Описание',
          doc_type: 'runbook',
          tags: ['ops'],
          status: 'ready',
          chunk_count: 3,
          error_code: null,
        },
        error: null,
      },
      'maybeSingle',
    );
    const chunkChain = chain(
      {
        data: [
          { id: 'c-1', chunk_index: 0, content: 'Первый', meta_headers: { section: 'Введение' } },
          { id: 'c-2', chunk_index: 1, content: 'Второй', meta_headers: { h2: 'Релиз' } },
          { id: 'c-3', chunk_index: 2, content: 'Третий', meta_headers: {} },
        ],
        error: null,
      },
      'range',
    );
    const from = vi.fn((table: string) =>
      table === 'workspace_documents' ? docChain : chunkChain,
    );
    mockGetSupabaseClient.mockReturnValue({ from });

    const result = await getDoc({ key: KEY, document_id: 'd-1', limit: 2 });

    expect(result.document).toMatchObject({
      id: 'd-1',
      filename: 'guide.md',
      title: 'Гайд',
      doc_type: 'runbook',
      tags: ['ops'],
    });
    expect(result.chunks.map((chunk) => chunk.chunk_id)).toEqual(['c-1', 'c-2']);
    expect(result.chunks[0].section).toBe('Введение');
    expect(result.chunks[1].section).toBe('Релиз');
    expect(result.truncated).toBe(true);
    expect(result.next_cursor).toBe('2');
    expect(result.total_chunks).toBe(3);
    expect(chunkChain.range).toHaveBeenCalledWith(0, 2);
  });

  it('обрезает ответ по лимиту символов и отдаёт курсор', async () => {
    const docChain = chain(
      {
        data: {
          id: 'd-1',
          filename: 'big.md',
          title: null,
          description: null,
          doc_type: null,
          tags: [],
          status: 'ready',
          chunk_count: 2,
          error_code: null,
        },
        error: null,
      },
      'maybeSingle',
    );
    const big = 'а'.repeat(5000);
    const chunkChain = chain(
      {
        data: [
          { id: 'c-1', chunk_index: 0, content: big, meta_headers: {} },
          { id: 'c-2', chunk_index: 1, content: big, meta_headers: {} },
        ],
        error: null,
      },
      'range',
    );
    mockGetSupabaseClient.mockReturnValue({
      from: vi.fn((table: string) =>
        table === 'workspace_documents' ? docChain : chunkChain,
      ),
    });

    const result = await getDoc({ key: KEY, document_id: 'd-1', limit: 2 });
    expect(result.chunks).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.next_cursor).toBe('1');
    expect(result.document.title).toBe('big.md');
  });

  it('отклоняет несуществующий и неготовый документ', async () => {
    const notFound = chain({ data: null, error: null }, 'maybeSingle');
    mockGetSupabaseClient.mockReturnValue({ from: vi.fn(() => notFound) });
    await expect(getDoc({ key: KEY, document_id: 'missing' })).rejects.toMatchObject({
      type: 'document_not_found',
    });

    const failed = chain(
      { data: { id: 'd-2', status: 'failed', error_code: 'secret_detected' }, error: null },
      'maybeSingle',
    );
    mockGetSupabaseClient.mockReturnValue({ from: vi.fn(() => failed) });
    await expect(getDoc({ key: KEY, document_id: 'd-2' })).rejects.toMatchObject({
      type: 'document_not_ready',
      message: expect.stringContaining('secret_detected'),
    });
  });

  it('некорректный cursor отклоняется как invalid_params', async () => {
    await expect(
      getDoc({ key: KEY, document_id: 'd-1', cursor: 'abc' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });
});
