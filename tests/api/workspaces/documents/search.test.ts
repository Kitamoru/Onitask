import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
});

vi.mock('@/lib/telegram/validate', () => ({
  validateTelegramInitData: vi.fn(async () => ({ valid: true, user: { id: 42 } })),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { GET } from '@/app/api/workspaces/[id]/documents/search/route';
import { createServerClient } from '@core/supabase';

function chain(result: unknown) {
  const c: Record<string, any> = {};
  c.select = vi.fn(() => c);
  c.eq = vi.fn(() => c);
  c.maybeSingle = vi.fn(async () => result);
  return c;
}

function request(qs: string): NextRequest {
  return {
    url: 'https://onitask.example/api/workspaces/ws-1/documents/search?' + qs,
    headers: { get: () => 'init-data' },
  } as unknown as NextRequest;
}

const params = { params: Promise.resolve({ id: 'ws-1' }) };

function installRpc(rpc: any) {
  vi.mocked(createServerClient).mockReturnValue({
    from: vi.fn((table: string) => {
      if (table === 'profiles') return chain({ data: { id: 'p-1' }, error: null });
      if (table === 'workers') return chain({ data: { id: 'w-1' }, error: null });
      return {};
    }),
    rpc,
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/workspaces/[id]/documents/search', () => {
  it('ищет по workspace из пути и маппит выдачу', async () => {
    const rpc = vi.fn(async () => ({
      data: [
        {
          chunk_id: 'c-1',
          document_id: 'd-1',
          filename: 'guide.md',
          doc_title: 'Гайд',
          section: 'Релиз',
          content: 'Регламент релиза описан здесь',
          score: 0.5,
          channels: ['fts', 'trgm'],
        },
      ],
      error: null,
    }));
    installRpc(rpc);

    const res = await GET(request('q=' + encodeURIComponent('регламент')), params);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(rpc).toHaveBeenCalledWith('search_doc_chunks', {
      p_workspace_id: 'ws-1',
      p_query: 'регламент',
      p_match_count: 8,
      p_query_embedding: null,
      p_min_similarity: 0.68,
      p_document_id: null,
    });
    expect(json.data.items[0]).toMatchObject({
      chunk_id: 'c-1',
      document_id: 'd-1',
      title: 'Гайд',
      section: 'Релиз',
      source: 'hybrid',
    });
  });

  it('отклоняет пустой запрос и некорректный document_id до RPC', async () => {
    const rpc = vi.fn();
    installRpc(rpc);

    const empty = await GET(request('q='), params);
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe('invalid_query');

    const badDoc = await GET(request('q=x&document_id=not-uuid'), params);
    expect(badDoc.status).toBe(400);
    expect((await badDoc.json()).error).toBe('invalid_document_id');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('отозванный участник (is_active=false) → 403 до RPC', async () => {
    const rpc = vi.fn();
    const workerEqs: Array<[string, unknown]> = [];
    const hasActiveFilter = () => workerEqs.some(([c, v]) => c === 'is_active' && v === true);
    vi.mocked(createServerClient).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'profiles') return chain({ data: { id: 'p-1' }, error: null });
        if (table === 'workers') {
          const c: Record<string, any> = {};
          c.select = vi.fn(() => c);
          c.eq = vi.fn((col: string, val: unknown) => {
            workerEqs.push([col, val]);
            return c;
          });
          c.maybeSingle = vi.fn(async () => ({
            data: hasActiveFilter() ? null : { id: 'w-1' },
            error: null,
          }));
          return c;
        }
        return {};
      }),
      rpc,
    } as never);

    const res = await GET(request('q=регламент'), params);
    expect(res.status).toBe(403);
    expect(workerEqs).toContainEqual(['is_active', true]);
    expect(rpc).not.toHaveBeenCalled();
  });
});
