import { describe, expect, it, vi, beforeEach } from 'vitest';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';
const TASK_ID = '11111111-1111-4111-8111-111111111111';

const mockGetSupabaseClient = vi.hoisted(() => vi.fn());
const mockQuota = vi.hoisted(() => vi.fn(async () => {}));
const mockLog = vi.hoisted(() => vi.fn(async () => {}));
const mockUpload = vi.hoisted(() => vi.fn());

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: mockGetSupabaseClient,
  checkAndDecrementQuota: mockQuota,
  logAgentEvent: mockLog,
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
}));
vi.mock('@core/shared/attachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@core/shared/attachments')>();
  return { ...actual, uploadAttachmentToStorage: mockUpload };
});

import { attachTaskFile } from '@core/domain/agent/attachTaskFile';

const KEY = {
  workspaceId: WS,
  agentName: 'Minimax',
  allowedTools: 'all' as const,
  canSendMessages: true,
  maxTasksPerMinute: 50,
  keyHash: 'hash',
  keyAgentName: 'Minimax',
  keyOwnerWorkerId: OWNER_ID,
  keyOwnerRole: 'owner' as const,
};

type Row = Record<string, unknown>;

function buildClient(opts: {
  task?: Row;
  attachments?: Array<{ id: string; filename: string }>;
  insertRow?: { id: string; created_at: string };
} = {}) {
  const task = opts.task ?? {
    id: TASK_ID,
    workspace_id: WS,
    parent_task_id: null,
    created_by: AGENT_WORKER_ID,
    assigned_to: null,
    column: 'backlog',
    version: 1,
    needs_human: false,
    title: 'Task',
    description: null,
    priority: 'medium',
    deadline: null,
    tags: [],
    complexity: 2,
  };
  const attachments = opts.attachments ?? [];
  const inserted = opts.insertRow ?? { id: 'att-1', created_at: '2026-12-28T00:00:00.000Z' };

  const chain = (table: string) => {
    const filters: Row = {};
    let columns = '';
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Row = {};
    const self: Record<string, unknown> = {};
    const resolve = () => {
      if (mode === 'insert') {
        return { data: null, error: null };
      }
      if (table === 'tasks') {
        if (Object.keys(filters).length > 0 && filters.id && filters.id !== task.id) {
          return { data: null, error: null };
        }
        if (Object.keys(filters).length > 0 && filters.workspace_id && filters.workspace_id !== WS) {
          return { data: null, error: null };
        }
        return { data: task, error: null };
      }
      if (table === 'task_attachments') {
        if (columns.includes('created_at')) return { data: inserted, error: null };
        return { data: attachments, error: null };
      }
      return { data: null, error: null };
    };
    self.select = (cols: string) => { columns = cols; return self; };
    self.eq = (c: string, v: unknown) => { filters[c] = v; return self; };
    self.insert = (values: Row) => { mode = 'insert'; payload = values; return self; };
    self.maybeSingle = async () => resolve();
    self.single = async () => resolve();
    self.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(ok, bad);
    return self;
  };
  const client = { from: (table: string) => chain(table) };
  return client as unknown as ReturnType<typeof mockGetSupabaseClient>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUpload.mockImplementation(async (o: { filename: string }) => ({
    filename: o.filename,
    mime_type: 'text/markdown',
    size_bytes: 10,
    storage_path: WS + '/' + TASK_ID + '/abc.md',
  }));
});

describe('attachTaskFile (ONIT-112)', () => {
  it('прикрепляет md к своей задаче через существующий pipeline', async () => {
    mockGetSupabaseClient.mockReturnValue(buildClient());
    const res = await attachTaskFile({
      key: KEY as never,
      agentName: 'Minimax',
      task_id: TASK_ID,
      filename: 'solution.md',
      content: '# Решение\n\n- пункт',
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.attachment).toMatchObject({
      id: 'att-1',
      task_id: TASK_ID,
      filename: 'solution.md',
      source: 'mcp',
      author_type: 'agent',
    });
    expect(mockQuota).toHaveBeenCalledWith(WS, 'Minimax', 'board');
    expect(mockUpload).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: WS,
      taskId: TASK_ID,
      filename: 'solution.md',
      source: 'mcp',
      authorType: 'agent',
      uploadedBy: AGENT_WORKER_ID,
    }));
    expect(mockLog).toHaveBeenCalledWith(
      WS, 'Minimax', 'attach_task_file', TASK_ID,
      expect.stringContaining('solution.md'),
      expect.objectContaining({ filename: 'solution.md' }),
      null,
    );
  });

  it('отклоняет расширение, пустой content, NUL и размер до БД', async () => {
    for (const args of [
      { filename: 'x.pdf', content: 'text' },
      { filename: 'x.md', content: '   ' },
      { filename: 'x.csv', content: 'a\u0000b' },
      { filename: 'x.txt', content: 'a'.repeat(512 * 1024 + 1) },
    ]) {
      await expect(attachTaskFile({
        key: KEY as never, agentName: 'Minimax', task_id: TASK_ID, ...args,
      })).rejects.toMatchObject({ type: 'invalid_params' });
    }
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockQuota).not.toHaveBeenCalled();
  });

  it('запрещает чужую задачу и не списывает квоту', async () => {
    mockGetSupabaseClient.mockReturnValue(buildClient({
      task: {
        id: TASK_ID, workspace_id: WS, parent_task_id: null,
        created_by: OTHER_ID, assigned_to: OTHER_ID, column: 'backlog',
        version: 1, needs_human: false, title: 'Other', description: null,
        priority: 'medium', deadline: null, tags: [], complexity: 1,
      },
    }));
    await expect(attachTaskFile({
      key: KEY as never, agentName: 'Minimax', task_id: TASK_ID,
      filename: 'solution.md', content: 'text',
    })).rejects.toMatchObject({ type: 'task_forbidden' });
    expect(mockQuota).not.toHaveBeenCalled();
  });

  it('проверяет лимит 5 файлов и дубликат имени', async () => {
    mockGetSupabaseClient.mockReturnValue(buildClient({
      attachments: ['a', 'b', 'c', 'd', 'e'].map((n, i) => ({ id: 'id-' + i, filename: n + '.md' })),
    }));
    await expect(attachTaskFile({
      key: KEY as never, agentName: 'Minimax', task_id: TASK_ID,
      filename: 'new.md', content: 'text',
    })).rejects.toMatchObject({ type: 'max_files_limit_reached' });

    mockGetSupabaseClient.mockReturnValue(buildClient({
      attachments: [{ id: 'id-1', filename: 'solution.md' }],
    }));
    await expect(attachTaskFile({
      key: KEY as never, agentName: 'Minimax', task_id: TASK_ID,
      filename: 'SOLUTION.md', content: 'text',
    })).rejects.toMatchObject({ type: 'attachment_filename_exists' });
    expect(mockQuota).not.toHaveBeenCalled();
  });
});
