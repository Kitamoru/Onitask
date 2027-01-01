import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
  process.env.NEXT_PUBLIC_WEBAPP_URL = 'https://onitask.vercel.app';
});

vi.mock('@/lib/telegram/validate', () => ({
  validateTelegramInitData: vi.fn(async () => ({ valid: true, user: { id: 42 } })),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { GET as downloadGET, POST as signPOST } from '@/app/api/workspaces/[id]/documents/[documentId]/route';
import { createServerClient } from '@core/supabase';

function chain(result: unknown) {
  const c: Record<string, any> = {};
  c.select = vi.fn(() => c);
  c.eq = vi.fn(() => c);
  c.maybeSingle = vi.fn(async () => result);
  c.then = (fn: (v: unknown) => unknown) => Promise.resolve(fn(result));
  return c;
}

const WS = 'ws-1';

function reqWithHeader(): NextRequest {
  return { headers: { get: () => 'init-data' } } as unknown as NextRequest;
}

function setupSupabase(options: {
  doc?: Record<string, unknown> | null;
  worker?: Record<string, unknown> | null;
  download?: any;
}) {
  const download: any =
    options.download ??
    vi.fn(async () => ({
      data: new Blob(['# Гайд\nтекст'], { type: 'text/markdown' }),
      error: null,
    }));
  const db = {
    from: vi.fn((table: string) => {
      if (table === 'profiles') return chain({ data: { id: 'p-1' }, error: null });
      if (table === 'workers')
        return chain({
          data: options.worker === undefined ? { id: 'w-1' } : options.worker,
          error: null,
        });
      if (table === 'workspace_documents') return chain({ data: options.doc ?? null, error: null });
      return {};
    }),
    storage: { from: vi.fn(() => ({ download })) },
  };
  vi.mocked(createServerClient).mockReturnValue(db as never);
  return { db, download };
}

function params(documentId = 'd-1') {
  return { params: Promise.resolve({ id: WS, documentId }) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/workspaces/[id]/documents/[documentId] (скачивание файла)', () => {
  it('отдаёт документ из Storage с исходным именем и типом контента', async () => {
    const download = vi.fn(async () => ({
      data: new Blob(['# Гайд\nтекст'], { type: 'text/markdown' }),
      error: null,
    }));
    setupSupabase({
      doc: {
        id: 'd-1',
        filename: 'Гайд по KB.md',
        file_type: 'markdown',
        status: 'ready',
        storage_path: 'ws-1/stored.md',
      },
      download,
    });

    const res = await downloadGET(reqWithHeader(), params());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const disposition = res.headers.get('content-disposition') || '';
    expect(disposition).toContain('attachment;');
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent('Гайд по KB.md')}`);
    expect(await res.text()).toBe('# Гайд\nтекст');
    expect(download).toHaveBeenCalledWith('ws-1/stored.md');
  });

  it('для старого документа без storage_path пробует путь workspace/filename', async () => {
    const download = vi.fn(async () => ({
      data: new Blob(['legacy text'], { type: 'text/plain' }),
      error: null,
    }));
    setupSupabase({
      doc: {
        id: 'd-1',
        filename: 'legacy.txt',
        file_type: null,
        status: 'ready',
        storage_path: null,
      },
      download,
    });

    const res = await downloadGET(reqWithHeader(), params());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(download).toHaveBeenCalledWith('ws-1/legacy.txt');
  });

  it('не отдаёт failed-документ (включая заблокированные секреты)', async () => {
    const { download } = setupSupabase({
      doc: {
        id: 'd-1',
        filename: 'secret.md',
        file_type: 'markdown',
        status: 'failed',
        storage_path: 'ws-1/secret.md',
      },
    });

    const res = await downloadGET(reqWithHeader(), params());
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json).toMatchObject({ success: false, error: 'document_not_available' });
    expect(download).not.toHaveBeenCalled();
  });

  it('возвращает 404, если файла нет в Storage', async () => {
    const download = vi.fn(async () => ({
      data: null,
      error: { message: 'not found' },
    }));
    setupSupabase({
      doc: {
        id: 'd-1',
        filename: 'gone.md',
        file_type: 'markdown',
        status: 'ready',
        storage_path: 'ws-1/gone.md',
      },
      download,
    });

    const res = await downloadGET(reqWithHeader(), params());
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json).toMatchObject({ success: false, error: 'file_not_found' });
  });

  it('не пускает пользователя, не состоящего в workspace', async () => {
    const { download } = setupSupabase({
      worker: null,
      doc: {
        id: 'd-1',
        filename: 'guide.md',
        file_type: 'markdown',
        status: 'ready',
        storage_path: 'ws-1/guide.md',
      },
    });

    const res = await downloadGET(reqWithHeader(), params());
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json).toMatchObject({ success: false, error: 'forbidden' });
    expect(download).not.toHaveBeenCalled();
  });

  it('POST выдаёт подписанный URL, GET по токену отдаёт файл без initData', async () => {
    const download = vi.fn(async () => ({
      data: new Blob(['# Привет'], { type: 'text/markdown' }),
      error: null,
    }));
    const { db } = setupSupabase({
      doc: {
        id: 'd-1',
        filename: 'Гайд.md',
        file_type: 'markdown',
        status: 'ready',
        storage_path: 'ws-1/stored.md',
      },
      download,
    });

    const postRes = await signPOST(reqWithHeader(), params());
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.success).toBe(true);
    expect(postJson.filename).toBe('Гайд.md');
    expect(postJson.url).toMatch(
      /^https:\/\/onitask\.vercel\.app\/api\/workspaces\/ws-1\/documents\/d-1\?t=/,
    );

    const url = new URL(postJson.url);
    (db.from as any).mockClear();
    const tokenReq = {
      headers: { get: () => null },
      nextUrl: { searchParams: url.searchParams },
    } as unknown as NextRequest;

    const getRes = await downloadGET(tokenReq, params());
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('# Привет');
    expect(db.from).toHaveBeenCalledWith('workspace_documents');
    expect(db.from).not.toHaveBeenCalledWith('profiles');
    expect(db.from).not.toHaveBeenCalledWith('workers');
    expect(download).toHaveBeenCalledWith('ws-1/stored.md');
  });

  it('POST не подписывает failed-документ', async () => {
    const { download } = setupSupabase({
      doc: {
        id: 'd-1',
        filename: 'secret.md',
        file_type: 'markdown',
        status: 'failed',
        storage_path: 'ws-1/secret.md',
      },
    });

    const res = await signPOST(reqWithHeader(), params());
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json).toMatchObject({ success: false, error: 'document_not_available' });
    expect(download).not.toHaveBeenCalled();
  });

  it('отозванный участник (is_active=false) → 403 до обращения к Storage', async () => {
    const workerEqs: Array<[string, unknown]> = [];
    const hasActiveFilter = () => workerEqs.some(([c, v]) => c === 'is_active' && v === true);
    const download = vi.fn();
    const db = {
      from: vi.fn((table: string) => {
        if (table === 'profiles') return chain({ data: { id: 'p-1' }, error: null });
        if (table === 'workers') {
          const c: Record<string, any> = {};
          c.select = vi.fn(() => c);
          c.eq = vi.fn((col: string, val: unknown) => {
            workerEqs.push([col, val]);
            return c;
          });
          // Строка воркера есть только если маршрут НЕ применил фильтр —
          // тогда тест упал бы (не 403), а с фильтром приходит null.
          c.maybeSingle = vi.fn(async () => ({
            data: hasActiveFilter() ? null : { id: 'w-1' },
            error: null,
          }));
          c.then = (fn: (v: unknown) => unknown) =>
            Promise.resolve(fn({ data: hasActiveFilter() ? null : { id: 'w-1' }, error: null }));
          return c;
        }
        if (table === 'workspace_documents') {
          return chain({
            data: { id: 'd-1', filename: 'a.md', file_type: 'markdown', status: 'ready', storage_path: 'ws-1/a.md' },
            error: null,
          });
        }
        return {};
      }),
      storage: { from: vi.fn(() => ({ download })) },
    };
    vi.mocked(createServerClient).mockReturnValue(db as never);

    const res = await downloadGET(reqWithHeader(), params());
    expect(res.status).toBe(403);
    expect(workerEqs).toContainEqual(['is_active', true]);
    expect(download).not.toHaveBeenCalled();
  });
});
