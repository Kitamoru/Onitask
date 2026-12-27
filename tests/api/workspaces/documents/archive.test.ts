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

import { GET as exportGET } from '@/app/api/workspaces/[id]/documents/export/route';
import { POST as importPOST } from '@/app/api/workspaces/[id]/documents/import/route';
import { createServerClient } from '@core/supabase';
import { createZip, readZip } from '@core/server/zip';

function chain(result: unknown) {
  const c: Record<string, any> = {};
  c.select = vi.fn(() => c);
  c.eq = vi.fn(() => c);
  c.neq = vi.fn(() => c);
  c.order = vi.fn(() => c);
  c.single = vi.fn(async () => result);
  c.maybeSingle = vi.fn(async () => result);
  c.then = (fn: (v: unknown) => unknown) => Promise.resolve(fn(result));
  return c;
}

const WS = 'ws-1';
const params = { params: Promise.resolve({ id: WS }) };

function reqWithHeader(): NextRequest {
  return { headers: { get: () => 'init-data' } } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
  );
});

describe('documents export: KB-пакет zip', () => {
  it('складывает README и документы в zip', async () => {
    const docChain = chain({
      data: [
        {
          id: 'd-1',
          filename: 'guide.md',
          title: 'Гайд',
          description: 'Описание',
          tags: [],
          status: 'ready',
          storage_path: 'ws-1/stored.md',
          error_code: null,
        },
      ],
      error: null,
    });
    const download = vi.fn(async () => ({
      data: new Blob(['# Гайд\nтекст'], { type: 'text/markdown' }),
      error: null,
    }));
    vi.mocked(createServerClient).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'profiles') return chain({ data: { id: 'p-1' }, error: null });
        if (table === 'workers') return chain({ data: { id: 'w-1' }, error: null });
        if (table === 'workspace_documents') return docChain;
        return {};
      }),
      storage: { from: vi.fn(() => ({ download })) },
    } as never);

    const res = await exportGET(reqWithHeader(), params);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');

    const zip = Buffer.from(await res.arrayBuffer());
    const entries = readZip(zip, { maxEntries: 10, maxTotalBytes: 1024 * 1024 });
    expect(entries.map((entry) => entry.name)).toEqual(['README.md', 'guide.md']);
    expect(entries[1].data.toString('utf8')).toContain('# Гайд');
    expect(entries[0].data.toString('utf8')).toContain('[Гайд](guide.md)');
    expect(download).toHaveBeenCalledWith('ws-1/stored.md');
  });
});

describe('documents import: KB-пакет zip', () => {
  function makeImportDb(options: { existing?: Array<Record<string, unknown>> } = {}) {
    const upload = vi.fn(async () => ({ error: null }));
    const remove = vi.fn(async () => ({ error: null }));
    const docInsert = vi.fn((_payload: Record<string, unknown>) => ({
      select: vi.fn(() => ({
        single: vi.fn(async () => ({
          data: { id: 'd-new', filename: _payload.filename },
          error: null,
        })),
      })),
    }));
    const findingsInsert = vi.fn(async (_rows: unknown[]) => ({ error: null }));
    const linksInsert = vi.fn(async (_rows: unknown[]) => ({ error: null }));
    const queueInsert = vi.fn(() => ({
      select: vi.fn(() => ({
        single: vi.fn(async () => ({ data: { id: 'job-1' }, error: null })),
      })),
    }));

    const db = {
      from: vi.fn((table: string) => {
        if (table === 'profiles') return chain({ data: { id: 'p-1' }, error: null });
        if (table === 'workers') return chain({ data: { id: 'w-1', role: 'admin' }, error: null });
        if (table === 'workspace_settings')
          return chain({
            data: { doc_kb_config: { max_files: 20, max_total_bytes: 5_000_000 } },
            error: null,
          });
        if (table === 'workspace_documents')
          return {
            select: vi.fn(() =>
              chain({ data: options.existing ?? [], error: null }),
            ),
            insert: docInsert,
          };
        if (table === 'workspaces') return chain({ data: { task_prefix: 'TST' }, error: null });
        if (table === 'workspace_document_findings') return { insert: findingsInsert };
        if (table === 'workspace_doc_links') return { insert: linksInsert };
        if (table === 'enrichment_queue') return { insert: queueInsert };
        return {};
      }),
      storage: { from: vi.fn(() => ({ upload, remove })) },
    };
    vi.mocked(createServerClient).mockReturnValue(db as never);
    return { db, upload, remove, docInsert, findingsInsert, linksInsert, queueInsert };
  }

  function importRequest(zip: Buffer, name = 'kb.zip'): NextRequest {
    const file = new File([new Uint8Array(zip) as unknown as BlobPart], name, {
      type: 'application/zip',
    });
    return {
      headers: { get: () => 'init-data' },
      formData: async () => ({ get: (key: string) => (key === 'file' ? file : null) }),
    } as unknown as NextRequest;
  }

  it('импортирует документы из архива и ставит их в очередь', async () => {
    const made = makeImportDb();
    const zip = createZip([
      {
        name: 'README.md',
        data: Buffer.from('# База знаний'),
      },
      {
        name: 'docs/guide.md',
        data: Buffer.from(
          ['---', 'title: Гайд', 'tags: [ops]', '---', '# Гайд', 'Ссылка [есть](README.md)'].join(
            '\n',
          ),
        ),
      },
    ]);

    const res = await importPOST(importRequest(zip), params);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(made.upload).toHaveBeenCalledTimes(2);
    expect(made.docInsert).toHaveBeenCalledTimes(2);
    const payload = made.docInsert.mock.calls[0][0];
    expect(payload.filename).toBe('README.md');
    const guidePayload = made.docInsert.mock.calls[1][0];
    expect(guidePayload.title).toBe('Гайд');
    expect(guidePayload.tags).toEqual(['ops']);
    expect(made.queueInsert).toHaveBeenCalledTimes(2);
  });

  it('секрет в архиве блокирует весь импорт до Storage', async () => {
    const made = makeImportDb();
    const zip = createZip([
      {
        name: 'secret.md',
        data: Buffer.from('Ключ: AKIA7F3K9Q2M8Z1P4R6T'),
      },
    ]);

    const res = await importPOST(importRequest(zip), params);
    const json = await res.json();

    expect(res.status).toBe(422);
    expect(json.error).toBe('secret_detected');
    expect(JSON.stringify(json)).not.toContain('AKIA7F3K9Q2M8Z1P4R6T');
    expect(made.upload).not.toHaveBeenCalled();
    expect(made.docInsert).not.toHaveBeenCalled();
  });
});
