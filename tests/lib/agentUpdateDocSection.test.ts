import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';

const AGENT_WORKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const WS = 'ws-1';
const DOC_ID = '22222222-2222-4222-8222-222222222222';

const mockGetSupabaseClient = vi.hoisted(() => vi.fn());
const mockQuota = vi.hoisted(() => vi.fn(async () => {}));
const mockLog = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@core/shared/mcpAuth', () => ({
  getSupabaseClient: mockGetSupabaseClient,
  checkAndDecrementQuota: mockQuota,
  logAgentEvent: mockLog,
  resolveAgentWorkerId: vi.fn(async () => AGENT_WORKER_ID),
}));

import { updateDocSection } from '@core/domain/agent/updateDocSection';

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

function sha(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

const RAW = [
  '---',
  'title: Guide',
  '---',
  '',
  '# Guide',
  '',
  '## Релизы',
  '',
  '- старый факт',
  '',
].join('\n');
const CHECKSUM = sha(RAW);
const DOC = {
  id: DOC_ID,
  filename: 'guide.md',
  file_type: 'markdown',
  size_bytes: Buffer.byteLength(RAW, 'utf8'),
  checksum: CHECKSUM,
  status: 'ready',
  storage_path: WS + '/doc.md',
};

interface MockOpts {
  settings?: { doc_kb_config?: Record<string, unknown>; workspace_context?: string | null } | null;
  docs?: Array<Record<string, unknown>>;
  doc?: Record<string, unknown> | null;
  downloadText?: string;
  updateResult?: Record<string, unknown> | null;
  updateError?: { message: string; code?: string } | null;
  uploadError?: { message: string } | null;
  rpcResult?: unknown;
  rpcError?: { message: string } | null;
  queueError?: { message: string } | null;
}

function buildClient(opts: MockOpts = {}) {
  const state = {
    uploads: [] as Array<{ path: string; bytes: Uint8Array; options: unknown }>,
    removes: [] as string[][],
    updates: [] as Array<{ table: string; filters: Record<string, unknown>; payload: Record<string, unknown>; hadSelect: boolean }>,
    queue: [] as Array<Record<string, unknown>>,
    rpc: [] as Array<{ name: string; args: Record<string, unknown> }>,
    downloads: [] as string[],
  };
  const settings = opts.settings === undefined ? { doc_kb_config: {}, workspace_context: null } : opts.settings;
  const docs = opts.docs ?? [DOC];
  const doc = opts.doc === undefined ? DOC : opts.doc;

  const chain = (table: string) => {
    const filters: Record<string, unknown> = {};
    let columns = '';
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Record<string, unknown> = {};
    let hadSelect = false;
    const self: Record<string, unknown> = {};

    const resolveList = () => {
      if (table === 'workspace_documents') {
        if (filters.id !== undefined) return { data: doc, error: null };
        return { data: docs, error: null };
      }
      if (table === 'workspace_settings') return { data: settings, error: null };
      if (table === 'workspaces') return { data: { task_prefix: 'ONIT' }, error: null };
      return { data: null, error: null };
    };
    const resolveMaybe = () => {
      if (table === 'workspace_documents' && mode === 'update') {
        return {
          data: opts.updateResult === undefined ? { id: DOC_ID } : opts.updateResult,
          error: opts.updateError ?? null,
        };
      }
      if (table === 'enrichment_queue' && mode === 'insert') {
        return opts.queueError
          ? { data: null, error: opts.queueError }
          : { data: { id: 'queue-1' }, error: null };
      }
      return resolveList();
    };
    const resolveAwaited = () => {
      if (table === 'enrichment_queue' && mode === 'insert') {
        return opts.queueError
          ? { data: null, error: opts.queueError }
          : { data: { id: 'queue-1' }, error: null };
      }
      if (mode === 'update') return { data: null, error: opts.updateError ?? null };
      return resolveList();
    };

    self.select = (cols: string) => {
      columns = cols;
      if (mode === 'update') hadSelect = true;
      return self;
    };
    self.eq = (c: string, v: unknown) => { filters[c] = v; return self; };
    self.update = (values: Record<string, unknown>) => {
      mode = 'update';
      payload = values;
      return self;
    };
    self.insert = (values: Record<string, unknown>) => {
      mode = 'insert';
      payload = values;
      if (table === 'enrichment_queue') state.queue.push(values);
      return self;
    };
    self.maybeSingle = async () => {
      if (table === 'workspace_documents' && mode === 'update') {
        state.updates.push({ table, filters: { ...filters }, payload, hadSelect });
      }
      return resolveMaybe();
    };
    self.single = async () => resolveMaybe();
    self.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
      if (mode === 'update') {
        state.updates.push({ table, filters: { ...filters }, payload, hadSelect });
      }
      return Promise.resolve(resolveAwaited()).then(ok, bad);
    };
    return self;
  };

  const storageBucket = {
    download: async (path: string) => {
      state.downloads.push(path);
      return {
        data: { text: async () => opts.downloadText ?? RAW },
        error: null,
      };
    },
    upload: async (path: string, bytes: Uint8Array, options: unknown) => {
      state.uploads.push({ path, bytes, options });
      return { error: opts.uploadError ?? null };
    },
    remove: async (paths: string[]) => {
      state.removes.push(paths);
      return { error: null };
    },
  };

  const client = {
    from: (table: string) => chain(table),
    storage: { from: vi.fn(() => storageBucket) },
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpc.push({ name, args });
      if (opts.rpcError) return { data: null, error: opts.rpcError };
      return { data: opts.rpcResult === undefined ? 'history-doc-id' : opts.rpcResult, error: null };
    },
    __state: state,
  };
  return client as unknown as ReturnType<typeof mockGetSupabaseClient> & { __state: typeof state };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  vi.stubEnv('DOC_SECRET_GUARD_MODE', 'block');
});

describe('updateDocSection (ONIT-113)', () => {
  it('append в существующую секцию: CAS update, Storage, очередь и аудит', async () => {
    const client = buildClient();
    mockGetSupabaseClient.mockReturnValue(client);
    const res = await updateDocSection({
      key: KEY as never,
      agentName: 'Minimax',
      document_id: DOC_ID,
      heading: 'Релизы',
      mode: 'append',
      content: '- новый факт',
      expected_checksum: CHECKSUM,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.changed).toBe(true);
    expect(res.status).toBe('processing');
    expect(res.created_document).toBe(false);
    expect(mockQuota).toHaveBeenCalledWith(WS, 'Minimax', 'board');
    expect(client.__state.downloads).toEqual([DOC.storage_path]);
    expect(client.__state.uploads).toHaveLength(1);
    const uploaded = client.__state.uploads[0];
    expect(uploaded.options).toMatchObject({ contentType: 'text/markdown', upsert: false });
    const uploadedText = Buffer.from(uploaded.bytes).toString('utf8');
    expect(uploadedText).toContain('- старый факт\n\n- новый факт');
    const newChecksum = sha(uploadedText);
    expect(res.checksum).toBe(newChecksum);
    const casUpdate = (client.__state.updates as Array<{ filters: Record<string, unknown>; payload: Record<string, unknown> }>).find((u) => u.payload.status === 'processing');
    expect(casUpdate).toBeTruthy();
    expect(casUpdate?.filters).toMatchObject({
      id: DOC_ID,
      workspace_id: WS,
      status: 'ready',
      checksum: CHECKSUM,
    });
    expect(casUpdate?.payload).toMatchObject({
      checksum: newChecksum,
      size_bytes: Buffer.byteLength(uploadedText, 'utf8'),
      status: 'processing',
    });
    expect(client.__state.queue).toHaveLength(1);
    expect(client.__state.queue[0]).toMatchObject({
      workspace_id: WS,
      type: 'doc_process',
      status: 'pending',
      payload: { document_id: DOC_ID, storage_path: uploaded.path, filename: 'guide.md' },
    });
    expect(mockLog).toHaveBeenCalledWith(
      WS, 'Minimax', 'update_doc_section', null,
      expect.stringContaining('Релизы'),
      expect.objectContaining({ document_id: DOC_ID, mode: 'append' }),
      null,
    );
  });

  it('повторный append того же блока возвращает changed=false без записи и квоты', async () => {
    mockGetSupabaseClient.mockReturnValue(buildClient());
    const res = await updateDocSection({
      key: KEY as never,
      agentName: 'Minimax',
      document_id: DOC_ID,
      heading: 'Релизы',
      mode: 'append',
      content: '- старый факт',
      expected_checksum: CHECKSUM,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.changed).toBe(false);
    expect(res.status).toBe('ready');
    expect(res.checksum).toBe(CHECKSUM);
    expect(mockQuota).not.toHaveBeenCalled();
    expect(mockLog).not.toHaveBeenCalled();
  });

  it('ошибки: checksum, статус, отсутствующая секция, секрет, лимит файла', async () => {
    mockGetSupabaseClient.mockReturnValue(buildClient());
    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax', document_id: DOC_ID,
      heading: 'Релизы', mode: 'append', content: '- x', expected_checksum: '0'.repeat(64),
    })).rejects.toMatchObject({ type: 'version_conflict' });

    mockGetSupabaseClient.mockReturnValue(buildClient({
      doc: { ...DOC, status: 'processing' },
    }));
    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax', document_id: DOC_ID,
      heading: 'Релизы', mode: 'append', content: '- x', expected_checksum: CHECKSUM,
    })).rejects.toMatchObject({ type: 'document_not_ready' });

    mockGetSupabaseClient.mockReturnValue(buildClient());
    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax', document_id: DOC_ID,
      heading: 'Нет такой', mode: 'replace', content: '- x', expected_checksum: CHECKSUM,
    })).rejects.toMatchObject({ type: 'heading_not_found' });

    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax', document_id: DOC_ID,
      heading: 'Релизы', mode: 'append', content: 'AKIA1234567890ABCDEF', expected_checksum: CHECKSUM,
    })).rejects.toMatchObject({ type: 'secret_detected' });

    mockGetSupabaseClient.mockReturnValue(buildClient({
      settings: { doc_kb_config: { max_file_bytes: 50 }, workspace_context: null },
    }));
    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax', document_id: DOC_ID,
      heading: 'Релизы', mode: 'append', content: '- x', expected_checksum: CHECKSUM,
    })).rejects.toMatchObject({ type: 'max_file_size_exceeded' });
  });

  it('bootstrap history.md при нуле документов создаёт документ через RPC и ставит queue', async () => {
    const client = buildClient({
      settings: { doc_kb_config: { max_files: 20 }, workspace_context: 'Делаем приложение.' },
      docs: [],
      doc: null,
      rpcResult: 'history-doc-id',
    });
    mockGetSupabaseClient.mockReturnValue(client);
    const res = await updateDocSection({
      key: KEY as never,
      agentName: 'Minimax',
      heading: '2026-12',
      mode: 'append',
      content: '- итог',
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.created_document).toBe(true);
    expect(res.document_id).toBe('history-doc-id');
    expect(client.__state.downloads).toHaveLength(0);
    expect(client.__state.uploads).toHaveLength(1);
    const uploadedText = Buffer.from(client.__state.uploads[0].bytes).toString('utf8');
    expect(uploadedText).toContain('title: История доски');
    expect(uploadedText).toContain('## Контекст доски');
    expect(uploadedText).toContain('Делаем приложение.');
    expect(uploadedText).toContain('## 2026-12');
    expect(uploadedText).toContain('- итог');
    expect(client.__state.rpc).toHaveLength(1);
    expect(client.__state.rpc[0]).toMatchObject({
      name: 'create_board_history_document',
      args: {
        p_workspace_id: WS,
        p_uploaded_by: AGENT_WORKER_ID,
        p_filename: 'history.md',
        p_checksum: sha(uploadedText),
        p_storage_path: client.__state.uploads[0].path,
      },
    });
    expect(client.__state.queue).toHaveLength(1);
    expect(mockLog).toHaveBeenCalledWith(
      WS, 'Minimax', 'update_doc_section', null,
      expect.stringContaining('history.md'),
      expect.objectContaining({ document_id: 'history-doc-id', created_document: true }),
      null,
    );
  });

  it('bootstrap запрещён, если документы уже есть или история уже удалялась', async () => {
    mockGetSupabaseClient.mockReturnValue(buildClient({ docs: [DOC], doc: DOC }));
    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax',
      heading: '2026-12', mode: 'append', content: '- x',
    })).rejects.toMatchObject({ type: 'document_id_required' });

    mockGetSupabaseClient.mockReturnValue(buildClient({
      docs: [],
      doc: null,
      settings: { doc_kb_config: { history_doc_id: 'old-id' }, workspace_context: null },
    }));
    await expect(updateDocSection({
      key: KEY as never, agentName: 'Minimax',
      heading: '2026-12', mode: 'append', content: '- x',
    })).rejects.toMatchObject({ type: 'history_doc_disabled' });
    expect(mockQuota).not.toHaveBeenCalled();
  });
});
