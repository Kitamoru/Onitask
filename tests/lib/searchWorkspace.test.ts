import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  supabase: null as any,
  tasksSearch: vi.fn(),
  searchDocs: vi.fn(),
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  ilikeCalls: [] as Array<{ column: string; pattern: string }>,
  docsCalls: [] as unknown[],
}));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});
vi.mock('../../src/lib/server/search/tasksSearch', () => ({
  searchTasksServer: mocks.tasksSearch,
}));
vi.mock('../../lib/domain/agent/searchDocs', () => ({
  searchDocs: async (params: unknown) => {
    mocks.docsCalls.push(params);
    return mocks.searchDocs(params);
  },
}));

import { searchWorkspace } from '../../lib/domain/agent/searchWorkspace';
import { DomainError } from '../../lib/shared/errors';

const KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: null,
  keyOwnerRole: null,
};

function patternMatches(pattern: string, value: string): boolean {
  let inner = pattern;
  if (inner.startsWith('%')) inner = inner.slice(1);
  if (inner.endsWith('%')) inner = inner.slice(0, -1);
  inner = inner.replace(/\\([\\%_])/g, '$1');
  return value.toLowerCase().includes(inner.toLowerCase());
}

function setupSupabase(options: {
  comments?: { data?: unknown[]; error?: unknown };
  attachments?: Array<Record<string, unknown>>;
  attachmentsError?: unknown;
  tasks?: Array<Record<string, unknown>>;
} = {}) {
  mocks.rpcCalls = [];
  mocks.ilikeCalls = [];
  const from = vi.fn((table: string) => {
    const filters: Array<[string, unknown]> = [];
    const ins: Array<[string, unknown[]]> = [];
    let pattern: string | null = null;
    let limitN: number | null = null;
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      filters.push([column, value]);
      return chain;
    });
    chain.in = vi.fn((column: string, values: unknown[]) => {
      ins.push([column, values]);
      return chain;
    });
    chain.ilike = vi.fn((column: string, value: string) => {
      pattern = value;
      mocks.ilikeCalls.push({ column, pattern: value });
      return chain;
    });
    chain.limit = vi.fn((n: number) => {
      limitN = n;
      return chain;
    });
    chain.then = (resolve: (value: unknown) => unknown) => {
      let rows: Array<Record<string, unknown>> = [];
      let error: unknown = null;
      if (table === 'task_attachments') {
        rows = options.attachments ?? [];
        error = options.attachmentsError ?? null;
        if (pattern) rows = rows.filter((row) => patternMatches(pattern!, String(row.filename)));
      } else if (table === 'tasks') {
        rows = options.tasks ?? [];
      }
      rows = rows.filter(
        (row) =>
          filters.every(([column, value]) => row[column] === value) &&
          ins.every(([column, values]) => values.includes(row[column])),
      );
      if (limitN !== null) rows = rows.slice(0, limitN);
      return Promise.resolve(resolve({ data: rows, error }));
    };
    return chain;
  });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    mocks.rpcCalls.push({ fn, args });
    return {
      data: options.comments?.data ?? [],
      error: options.comments?.error ?? null,
    };
  });
  return { from, rpc };
}

beforeEach(() => {
  mocks.tasksSearch.mockReset();
  mocks.searchDocs.mockReset();
  mocks.docsCalls = [];
  mocks.tasksSearch.mockResolvedValue({
    ok: true,
    items: [
      { id: 't1', title: 'Task One', prefix: 'ONIT', task_number: 5, column: 'backlog', priority: 'high', source: 'semantic' },
      { id: 't2', title: 'Task Two', prefix: 'ONIT', task_number: 6, column: 'review', priority: null, channel: 'trgm' },
    ],
    reason: null,
    include_reason: true,
    warnings: ['semantic_unavailable'],
  });
  mocks.searchDocs.mockResolvedValue({
    success: true,
    total: 2,
    items: [
      { chunk_id: 'k1', document_id: 'd1', filename: 'doc.md', title: 'Doc Title', section: 'Intro', snippet: 'doc snippet', score: 0.8, source: 'fts' },
      { chunk_id: 'k2', document_id: 'd1', filename: 'doc.md', title: 'Doc Title', section: 'Next', snippet: 'other', score: 0.5, source: 'fts' },
      { chunk_id: 'k3', document_id: 'd2', filename: 'second.md', title: 'Second', section: '', snippet: 'second snippet', score: 0.4, source: 'trgm' },
    ],
  });
  mocks.supabase = setupSupabase({
    comments: {
      data: [
        {
          comment_id: 'c1',
          task_id: 't1',
          task_title: 'Task One',
          full_id: 'ONIT-5',
          snippet: 'обсуждали релиз',
          author_name: 'Анна',
          created_at: '2027-01-01T10:00:00.000Z',
          score: 1,
        },
      ],
    },
    attachments: [
      { id: 'a1', task_id: 't1', workspace_id: 'ws-1', filename: 'my_file.xlsx', mime_type: 'xlsx-mime', size_bytes: 100 },
      { id: 'a2', task_id: 'missing', workspace_id: 'ws-1', filename: 'my_file_2.csv', mime_type: 'csv', size_bytes: 50 },
    ],
    tasks: [{ id: 't1', workspace_id: 'ws-1', title: 'Task One', full_id: 'ONIT-5', task_number: 5 }],
  });
});

describe('search_workspace: merged search', () => {
  it('merges tasks, comments, docs and attachments with dedupe, scoring and warnings', async () => {
    const res = await searchWorkspace({
      key: KEY,
      agentName: 'Agent',
      query: 'my_file',
      limit: 10,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.counts_by_entity).toEqual({ task: 2, comment: 1, doc: 2, attachment: 1 });
    expect(res.items).toHaveLength(6);
    expect(res.truncated).toBe(false);
    expect(res.warnings).toEqual(['semantic_unavailable']);
    const entities = res.items.map((item) => item.entity);
    expect(entities).toEqual(['task', 'comment', 'doc', 'attachment', 'task', 'doc']);
    expect(res.items[0]).toMatchObject({ entity: 'task', task_id: 't1', full_id: 'ONIT-5' });
    expect(res.items[0].score).toBe(1);
    expect(res.items[4]).toMatchObject({ entity: 'task', task_id: 't2', full_id: 'ONIT-6' });
    const comment = res.items.find((item) => item.entity === 'comment');
    expect(comment).toMatchObject({
      id: 'c1',
      task_id: 't1',
      full_id: 'ONIT-5',
      author_name: 'Анна',
      snippet: 'обсуждали релиз',
    });
    const docs = res.items.filter((item) => item.entity === 'doc');
    expect(docs.map((item) => item.id)).toEqual(['d1', 'd2']);
    expect(docs[0]).toMatchObject({ document_id: 'd1', title: 'Doc Title', section: 'Intro' });
    const attachment = res.items.find((item) => item.entity === 'attachment');
    expect(attachment).toMatchObject({
      id: 'a1',
      task_id: 't1',
      full_id: 'ONIT-5',
      filename: 'my_file.xlsx',
      mime_type: 'xlsx-mime',
      size_bytes: 100,
    });

    expect(mocks.tasksSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceIds: ['ws-1'],
        query: 'my_file',
        mode: 'both',
        limit: 10,
        semanticTimeoutMs: 7000,
        profileId: null,
      }),
    );
    expect(mocks.rpcCalls).toEqual([
      { fn: 'search_task_comments', args: { p_workspace_id: 'ws-1', p_query: 'my_file', p_limit: 10 } },
    ]);
    expect(mocks.docsCalls[0]).toMatchObject({ query: 'my_file', limit: 10 });
    expect((mocks.docsCalls[0] as { key: { workspaceId: string } }).key.workspaceId).toBe('ws-1');
    expect(mocks.ilikeCalls).toEqual([{ column: 'filename', pattern: '%my\\_file%' }]);
  });

  it('truncates to limit and reports truncated', async () => {
    const res = await searchWorkspace({ key: KEY, query: 'my_file', limit: 2 });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.items).toHaveLength(2);
    expect(res.truncated).toBe(true);
    expect(Object.values(res.counts_by_entity).reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('uses url-agnostic rank scoring and tie-breaks by entity order', async () => {
    mocks.searchDocs.mockResolvedValue({ success: true, total: 0, items: [] });
    mocks.tasksSearch.mockResolvedValue({ ok: true, items: [{ id: 't1', title: 'T1', prefix: 'ONIT', task_number: 1 }], reason: null, include_reason: true, warnings: [] });
    mocks.supabase = setupSupabase({ comments: { data: [] }, attachments: [] });
    const res = await searchWorkspace({ key: KEY, query: 'my_file' });
    expect(res.success).toBe(true);
    if (res.success) expect(res.items.map((item) => item.entity)).toEqual(['task']);
  });

  it('searches only selected entities', async () => {
    mocks.supabase = setupSupabase({ comments: { data: [] }, attachments: [] });
    const res = await searchWorkspace({ key: KEY, query: 'my_file', entities: ['docs'] });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.counts_by_entity).toEqual({ doc: 2 });
      expect(res.items.every((item) => item.entity === 'doc')).toBe(true);
    }
    expect(mocks.tasksSearch).not.toHaveBeenCalled();
    expect(mocks.rpcCalls).toEqual([]);
    expect(mocks.ilikeCalls).toEqual([]);
  });

  it('supports filter-only search (no text) and calls only the tasks source', async () => {
    mocks.tasksSearch.mockResolvedValue({
      ok: true,
      items: [{ id: 't9', title: 'Filtered', prefix: 'ONIT', task_number: 9, column: 'backlog' }],
      reason: null,
      include_reason: true,
      warnings: [],
    });
    mocks.supabase = setupSupabase({ comments: { data: [] }, attachments: [] });
    const res = await searchWorkspace({ key: KEY, query: '', filters: { columns: ['backlog'] } });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.items.map((item) => item.id)).toEqual(['t9']);
      expect(res.counts_by_entity).toEqual({ task: 1 });
    }
    expect(mocks.tasksSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: '', filters: { columns: ['backlog'] } }),
    );
    expect(mocks.rpcCalls).toEqual([]);
    expect(mocks.docsCalls).toEqual([]);
    expect(mocks.ilikeCalls).toEqual([]);
  });
});

describe('search_workspace: degradation', () => {
  it('returns partial results with warnings when sources fail', async () => {
    mocks.tasksSearch.mockResolvedValue({ ok: false, status: 500, error: 'database_error' });
    mocks.searchDocs.mockRejectedValue(new Error('docs down'));
    const supabase = setupSupabase({
      comments: { data: [], error: { message: 'rpc missing' } },
      attachments: [],
      attachmentsError: { message: 'attachments down' },
    });
    mocks.supabase = supabase;
    const res = await searchWorkspace({ key: KEY, query: 'my_file' });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.items).toEqual([]);
      expect(res.warnings).toEqual(
        expect.arrayContaining([
          'tasks_unavailable',
          'comments_unavailable',
          'docs_unavailable',
          'attachments_unavailable',
        ]),
      );
    }
  });
});

describe('search_workspace: validation', () => {
  it('validates query, entities, limit and filters', async () => {
    await expect(searchWorkspace({ key: KEY, query: 123 })).rejects.toBeInstanceOf(DomainError);
    await expect(searchWorkspace({ key: KEY, query: 'x'.repeat(201) })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(searchWorkspace({ key: KEY, query: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(searchWorkspace({ key: KEY, query: 'x', entities: [] })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(searchWorkspace({ key: KEY, query: 'x', entities: ['tasks', 'bad'] })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(searchWorkspace({ key: KEY, query: 'x', limit: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(searchWorkspace({ key: KEY, query: 'x', limit: 31 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(searchWorkspace({ key: KEY, query: 'x', limit: 1.5 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      searchWorkspace({ key: KEY, query: 'x', filters: { columns: ['bad'] } }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    expect(mocks.tasksSearch).not.toHaveBeenCalled();
  });
});
