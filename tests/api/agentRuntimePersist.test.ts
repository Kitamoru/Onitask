// Тест на persistRunAttachments — вызов реального кода с подставным клиентом.
//
// Функция вынесена из index.ts именно ради этого: index.ts грузит esm.sh и в
// vitest не поднимается, поэтому проверка дедупа регуляркой по исходнику была
// бы ровно тем ложно-зелёным тестом, о котором AGENTS.md §5 (комментарий
// удовлетворяет toContain). Здесь файл реально «загружается» и «вставляется»,
// а утверждения — на результат.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  cleanupUnsubmittedRuntimeAttachments,
  persistRunAttachments,
  resolveArtifactUrl,
  resolveGeneratedAttachments,
  uploadGeneratedArtifact,
} from '../../supabase/functions/agent-runtime/persistAttachments';

const TEXT = Buffer.from('привет, мир', 'utf8').toString('base64');

interface CallLog {
  uploads: string[];
  inserts: string[];
  removed: string[];
  /** Байты, которые реально ушли в Storage — проверяем доставку, а не манифест. */
  uploadedBytes: Uint8Array[];
  /** Полные строки task_attachments — проверяем авторство, а не только имя. */
  rows: Record<string, unknown>[];
}

/**
 * Подставной Supabase-клиент: считает вызовы и имитирует UNIQUE(execution_id,
 * filename) — повторная вставка того же имени даёт ошибку, как в БД.
 */
function makeClient(opts: { existing?: string[] } = {}): {
  client: unknown;
  log: CallLog;
} {
  const log: CallLog = { uploads: [], inserts: [], removed: [], uploadedBytes: [], rows: [] };
  const stored = new Set(opts.existing ?? []);

  const storage = {
    from: () => ({
      upload: async (path: string, bytes: Uint8Array) => {
        log.uploads.push(path);
        log.uploadedBytes.push(bytes);
        return { error: null };
      },
      remove: async (paths: string[]) => {
        log.removed.push(...paths);
        return { error: null };
      },
    }),
  };

  const client = {
    storage,
    from: (table: string) => {
      if (table !== 'task_attachments') throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          eq: async () => ({
            data: [...stored].map((filename) => ({ filename })),
            error: null,
          }),
        }),
        insert: async (row: { filename: string }) => {
          if (stored.has(row.filename)) {
            return { error: { message: 'duplicate key value violates unique constraint "uniq_exec_filename"' } };
          }
          stored.add(row.filename);
          log.inserts.push(row.filename);
          log.rows.push(row as Record<string, unknown>);
          return { error: null };
        },
      };
    },
  };

  return { client, log };
}

const baseOpts = {
  workspaceId: 'ws-1',
  taskId: 'task-1',
  executionId: 'exec-1',
  // Забор файла живёт по этим двум полям. В тестах на content_base64 fetch не
  // вызывается, но значения должны быть настоящими, иначе тест врал бы.
  baseUrl: 'https://drift.neuraldeep.ru/v1',
  apiKey: 'test-key',
};

// Тесты mintUploadTarget удалены вместе с функцией (ONIT-43, 2026-09-28).
// Кейс оказался не в формате URL: Drift получил исправный signedUrl, вернул
// правильный storage_path и отчитался «Файл успешно загружен в Storage» —
// объекта в бакете не было. Модель не умеет заливать по HTTP и предпочла это
// фолбэку, который сработал бы. Защита теперь на стороне промта: канал один,
// тело ответа, и его проверяет agentRuntimeProvider.test.ts.

describe('persistRunAttachments: дедуп по имени файла', () => {
  it('файл один раз попадает в Storage и в манифест', async () => {
    const { client, log } = makeClient();
    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'otchet.txt', content_base64: TEXT }],
    });

    expect(result.manifest).toHaveLength(1);
    expect(result.manifest[0].filename).toBe('otchet.txt');
    expect(result.failed).toEqual([]);
    expect(log.uploads).toHaveLength(1);
    expect(log.inserts).toEqual(['otchet.txt']);
  });

  it('авторство вложения пишется из uploadedBy (delete_task считает NULL чужим)', async () => {
    const { client, log } = makeClient();
    await persistRunAttachments(client, {
      ...baseOpts,
      uploadedBy: 'worker-agent-1',
      raw: [{ filename: 'otchet.txt', content_base64: TEXT }],
    });

    expect(log.rows[0]).toMatchObject({
      uploaded_by: 'worker-agent-1',
      author_type: 'agent',
      source: 'hosted_runtime',
    });
  });

  it('без uploadedBy вложение остаётся без автора (fail-closed, а не падение)', async () => {
    const { client, log } = makeClient();
    await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'otchet.txt', content_base64: TEXT }],
    });

    expect(log.rows[0]).toMatchObject({ uploaded_by: null });
  });

  it('два одинаковых имени в одной пачке не дают второй вставки', async () => {
    // Регресс: `already` собирался из БД один раз и внутрь цикла не
    // пополнялся. Второй элемент с тем же именем ловил UNIQUE и попадал в
    // `failed` с причиной, которая читалась как ошибка загрузки файла.
    const { client, log } = makeClient();
    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [
        { filename: 'otchet.txt', content_base64: TEXT },
        { filename: 'otchet.txt', content_base64: TEXT },
      ],
    });

    expect(result.manifest).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(log.uploads).toHaveLength(1);
    expect(log.inserts).toEqual(['otchet.txt']);
  });

  it('имя, уже загруженное прошлой попыткой, пропускается', async () => {
    const { client, log } = makeClient({ existing: ['otchet.txt'] });
    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'otchet.txt', content_base64: TEXT }],
    });

    expect(result.manifest).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(log.uploads).toEqual([]);
  });

  it('ошибка вставки откатывает объект из Storage', async () => {
    // Стерно-тест на откат: без remove() в Storage остаётся сирота.
    const log: CallLog = { uploads: [], inserts: [], removed: [], uploadedBytes: [], rows: [] };
    const client = {
      storage: {
        from: () => ({
          upload: async (path: string, bytes: Uint8Array) => {
            log.uploads.push(path);
            log.uploadedBytes.push(bytes);
            return { error: null };
          },
          remove: async (paths: string[]) => {
            log.removed.push(...paths);
            return { error: null };
          },
        }),
      },
      from: () => ({
        select: () => ({ eq: async () => ({ data: [], error: null }) }),
        insert: async () => ({ error: { message: 'boom' } }),
      }),
    };

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'otchet.txt', content_base64: TEXT }],
    });

    expect(result.manifest).toEqual([]);
    expect(result.failed).toEqual([{ filename: 'otchet.txt', reason: 'boom' }]);
    expect(log.removed).toEqual(log.uploads);
  });

  it('пустой raw не ходит в базу вовсе', async () => {
    const { client, log } = makeClient();
    const result = await persistRunAttachments(client, { ...baseOpts, raw: undefined });
    expect(result).toEqual({ manifest: [], rejected: [], failed: [] });
    expect(log.uploads).toEqual([]);
  });
});

// ============================================================================
// Забор файла по source_path (ONIT-43, шаг 3)
// ============================================================================

const CSV_BYTES = Buffer.from('probe,1\n', 'utf8');
const CSV_MIME = 'text/csv';

/** Ответ fetch, которого ждёт fetchArtifactBytes. */
function artifactResponse(status: number, body?: Buffer): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => (body ?? Buffer.alloc(0)),
  } as unknown as Response;
}

describe('resolveArtifactUrl: хост берётся только из коннектора', () => {
  const BASE = 'https://drift.neuraldeep.ru/v1';

  it('собирает <base>/files/<путь>', () => {
    expect(resolveArtifactUrl(BASE, 'otchet/presidents_usa.xlsx')?.toString()).toBe(
      'https://drift.neuraldeep.ru/v1/files/otchet/presidents_usa.xlsx',
    );
  });

  it('кодирует сегменты пути', () => {
    expect(resolveArtifactUrl(BASE, 'отчёт 1.csv')?.toString()).toBe(
      'https://drift.neuraldeep.ru/v1/files/%D0%BE%D1%82%D1%87%D1%91%D1%82%201.csv',
    );
  });

  // Каждый следующий пункт — попытка увести запрос с хоста коннектора.
  it.each([
    ['traversal', '../../etc/passwd'],
    ['абсолютный путь', '/etc/passwd'],
    ['чужая схема', 'http://evil.example/x.csv'],
    ['протокол-относительный', '//evil.example/x.csv'],
    ['пусто', ''],
  ])('отклоняет %s', (_label, path) => {
    expect(resolveArtifactUrl(BASE, path)).toBeNull();
  });

  it('не доверяет не-https base_url коннектора', () => {
    expect(resolveArtifactUrl('http://drift.neuraldeep.ru/v1', 'x.csv')).toBeNull();
  });

  it('не доверяет мусорному base_url', () => {
    expect(resolveArtifactUrl('не url', 'x.csv')).toBeNull();
  });
});

describe('persistRunAttachments: забор по source_path', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('скачивает файл, кладёт в Storage и пишет манифест', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      seen.push(url);
      return artifactResponse(200, CSV_BYTES);
    });
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'presidents_usa.csv', source_path: 'out/presidents_usa.csv' }],
    });

    expect(seen).toEqual(['https://drift.neuraldeep.ru/v1/files/out/presidents_usa.csv']);
    expect(result.manifest).toHaveLength(1);
    expect(result.manifest[0]).toMatchObject({ filename: 'presidents_usa.csv', mime_type: CSV_MIME });
    expect(result.failed).toEqual([]);
    // Байты реально доехали до Storage, а не «записались в манифест».
    expect(log.uploads).toHaveLength(1);
    expect(log.inserts).toEqual(['presidents_usa.csv']);
  });

  it('файл больше потолка ответа проходит — размер не измеряем в токенах', async () => {
    const big = Buffer.alloc(700 * 1024, 0x41); // 700 КБ: base64 в 8k токенов не влез бы
    vi.stubGlobal('fetch', async () => artifactResponse(200, big));
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'big.csv', source_path: 'big.csv' }],
    });

    expect(result.failed).toEqual([]);
    expect(log.uploads).toHaveLength(1);
  });

  it('404 → failed с причиной, в манифест ничего не попадает', async () => {
    vi.stubGlobal('fetch', async () => artifactResponse(404));
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'otchet.csv', source_path: 'otchet.csv' }],
    });

    expect(result.manifest).toEqual([]);
    expect(result.failed[0].reason).toMatch(/HTTP 404/);
    expect(log.uploads).toEqual([]);
  });

  it('файл больше 10 МБ отбрасывается до загрузки', async () => {
    vi.stubGlobal('fetch', async () => artifactResponse(200, Buffer.alloc(11 * 1024 * 1024, 0x41)));
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'huge.csv', source_path: 'huge.csv' }],
    });

    expect(result.failed[0].reason).toMatch(/10MB/);
    expect(log.uploads).toEqual([]);
  });

  it('содержимое не совпало с расширением — файл отбрасывается', async () => {
    // Переименованный исполняемый файл под видом .png: магия байтов обязана его
    // поймать, иначе в Telegram уйдёт битый файл с доверенным именем.
    const fakePng = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(64, 0)]);
    vi.stubGlobal('fetch', async () => artifactResponse(200, fakePng));
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'chart.png', source_path: 'chart.png' }],
    });

    expect(result.failed[0].reason).toMatch(/does not match declared type/);
    expect(log.uploads).toEqual([]);
  });

  it('пустой ответ — отказ, а не файл нулевого размера', async () => {
    vi.stubGlobal('fetch', async () => artifactResponse(200, Buffer.alloc(0)));
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'empty.csv', source_path: 'empty.csv' }],
    });

    expect(result.failed[0].reason).toMatch(/empty/);
    expect(log.uploads).toEqual([]);
  });

  it('путь, ведущий не на хост коннектора, не фетчится вовсе', async () => {
    let called = false;
    vi.stubGlobal('fetch', async () => {
      called = true;
      return artifactResponse(200, CSV_BYTES);
    });
    const { client } = makeClient();

    // Такой элемент reviewAttachments уже отбросит, но если бы пробрался —
    // resolveArtifactUrl обязан вернуть null, а не увести запрос.
    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'x.csv', source_path: '../../secret' }],
    });

    expect(called).toBe(false);
    expect(result.manifest).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/relative workspace path/);
  });
});

describe('persistRunAttachments: текстовый канал (content_text)', () => {
  it('текст кладётся в Storage как UTF-8, без base64', async () => {
    const { client, log } = makeClient();
    const csv = 'Система;Цена\nADE Orca;100';

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'compare.csv', content_text: csv }],
    });

    expect(result.failed).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.manifest[0]).toMatchObject({ filename: 'compare.csv', mime_type: 'text/csv' });
    // Байты доехали именно как UTF-8 текст: base64-декодер тут не при чём.
    expect(log.uploadedBytes).toHaveLength(1);
    expect(Buffer.from(log.uploadedBytes[0]).toString('utf8')).toBe(csv);
  });

  it('текст для бинарного расширения до Storage не доходит', async () => {
    const { client, log } = makeClient();

    const result = await persistRunAttachments(client, {
      ...baseOpts,
      raw: [{ filename: 'report.xlsx', content_text: 'a;b' }],
    });

    expect(result.manifest).toEqual([]);
    expect(log.uploads).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/only allowed for csv, txt, md/);
  });
});

// ============================================================================
// ONIT-68: uploadGeneratedArtifact / resolveGeneratedAttachments / лимит total
// ============================================================================

const DOCX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);

function makeArtifactClient(opts: {
  existingRow?: Record<string, unknown> | null;
  existingBytes?: Uint8Array | null;
  rows?: Record<string, unknown>[];
  failUpload?: boolean;
  failInsert?: boolean;
  failDelete?: boolean;
  failRemove?: boolean;
} = {}) {
  const log = {
    uploads: [] as string[],
    uploadBytes: [] as Uint8Array[],
    uploadOptions: [] as Array<Record<string, unknown> | undefined>,
    downloads: [] as string[],
    inserts: [] as Record<string, unknown>[],
    updates: [] as Array<{ patch: Record<string, unknown>; col: string; val: unknown }>,
    removes: [] as string[],
    deletedIds: [] as string[],
    filters: [] as Array<[string, unknown]>,
  };
  const client = {
    storage: {
      from: () => ({
        upload: async (path: string, bytes: Uint8Array, uploadOpts?: Record<string, unknown>) => {
          if (opts.failUpload) return { error: { message: 'storage down' } };
          log.uploads.push(path);
          log.uploadBytes.push(bytes);
          log.uploadOptions.push(uploadOpts);
          return { error: null };
        },
        download: async (path: string) => {
          log.downloads.push(path);
          if (opts.existingBytes === undefined || opts.existingBytes === null) {
            return { data: null, error: { message: 'not found' } };
          }
          return { data: opts.existingBytes, error: null };
        },
        remove: async (paths: string[]) => {
          if (opts.failRemove) return { error: { message: 'remove failed' } };
          log.removes.push(...paths);
          return { error: null };
        },
      }),
    },
    from: (table: string) => {
      if (table !== 'task_attachments') throw new Error('unexpected table ' + table);
      return {
        select: () => {
          const chain: Record<string, unknown> = {};
          chain.eq = (col: string, val: unknown) => {
            log.filters.push([col, val]);
            return chain;
          };
          chain.in = (col: string, vals: unknown) => {
            log.filters.push([col, vals]);
            return chain;
          };
          chain.maybeSingle = async () => ({ data: opts.existingRow ?? null, error: null });
          chain.then = (resolve: (v: unknown) => unknown) =>
            resolve({ data: opts.rows ?? [], error: null });
          return chain;
        },
        insert: (row: Record<string, unknown>) => {
          log.inserts.push(row);
          const result = async () =>
            opts.failInsert
              ? { data: null, error: { message: 'insert failed' } }
              : { data: { id: 'att-new' }, error: null };
          return {
            select: () => ({ single: result }),
            then: (resolve: (v: unknown) => unknown) => resolve(result()),
          };
        },
        update: (patch: Record<string, unknown>) => ({
          eq: async (col: string, val: unknown) => {
            log.updates.push({ patch, col, val });
            return { error: null };
          },
        }),
        delete: () => ({
          in: async (col: string, vals: string[]) => {
            log.filters.push([col, vals]);
            log.deletedIds.push(...vals);
            return { error: opts.failDelete ? { message: 'delete failed' } : null };
          },
        }),
      };
    },
  };
  return { client: client as never, log };
}

describe('ONIT-68: uploadGeneratedArtifact', () => {
  const base = {
    workspaceId: 'ws-1',
    taskId: 'task-1',
    executionId: 'exec-1',
    filename: 'report.docx',
    bytes: DOCX_BYTES,
    uploadedBy: 'worker-agent',
  };

  it('загружает байты в Storage, путь строит сервер, пишет задачу/исполнение/автора', async () => {
    const { client, log } = makeArtifactClient();
    const res = await uploadGeneratedArtifact(client, base);

    expect(res.ok).toBe(true);
    expect(res.attachment).toMatchObject({
      id: 'att-new',
      filename: 'report.docx',
      mime_type:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: DOCX_BYTES.length,
    });
    expect(res.attachment?.storage_path).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.docx$/);
    expect(log.uploads).toHaveLength(1);
    expect(log.uploads[0]).not.toContain('report.docx');
    expect(log.inserts[0]).toMatchObject({
      workspace_id: 'ws-1',
      task_id: 'task-1',
      execution_id: 'exec-1',
      filename: 'report.docx',
      uploaded_by: 'worker-agent',
      author_type: 'agent',
      source: 'hosted_runtime',
    });
  });

  it('повторный вызов с тем же filename и теми же байтами идемпотентен', async () => {
    const { client, log } = makeArtifactClient({
      existingRow: {
        id: 'att-existing',
        filename: 'report.docx',
        mime_type: 'application/docx',
        size_bytes: DOCX_BYTES.length,
        storage_path: 'ws-1/task-1/existing.docx',
      },
      existingBytes: DOCX_BYTES,
    });
    const res = await uploadGeneratedArtifact(client, base);

    expect(res.ok).toBe(true);
    expect(res.attachment?.id).toBe('att-existing');
    expect(log.uploads).toHaveLength(0);
    expect(log.inserts).toHaveLength(0);
    expect(log.updates).toHaveLength(0);
    expect(log.downloads).toEqual(['ws-1/task-1/existing.docx']);
    expect(log.filters).toContainEqual(['execution_id', 'exec-1']);
    expect(log.filters).toContainEqual(['filename', 'report.docx']);
  });

  it('то же имя, но другие байты — перезаписывает объект и обновляет манифест', async () => {
    const oldBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const { client, log } = makeArtifactClient({
      existingRow: {
        id: 'att-existing',
        filename: 'report.docx',
        mime_type: 'application/docx',
        size_bytes: oldBytes.length,
        storage_path: 'ws-1/task-1/existing.docx',
      },
      existingBytes: oldBytes,
    });
    const res = await uploadGeneratedArtifact(client, base);

    expect(res.ok).toBe(true);
    expect(res.attachment).toMatchObject({
      id: 'att-existing',
      filename: 'report.docx',
      size_bytes: DOCX_BYTES.length,
      storage_path: 'ws-1/task-1/existing.docx',
    });
    expect(log.uploads).toEqual(['ws-1/task-1/existing.docx']);
    expect(log.uploadOptions[0]).toMatchObject({ upsert: true });
    expect(log.updates).toEqual([
      { patch: expect.objectContaining({ size_bytes: DOCX_BYTES.length }), col: 'id', val: 'att-existing' },
    ]);
    expect(log.inserts).toHaveLength(0);
  });

  it('отклоняет неподдерживаемое расширение, пустые байты и неверную магию', async () => {
    const { client } = makeArtifactClient();
    expect((await uploadGeneratedArtifact(client, { ...base, filename: 'a.exe' })).ok).toBe(false);
    expect((await uploadGeneratedArtifact(client, { ...base, bytes: new Uint8Array() })).ok).toBe(false);
    expect(
      (await uploadGeneratedArtifact(client, { ...base, bytes: new Uint8Array([1, 2, 3]) })).ok,
    ).toBe(false);
  });

  it('ошибка вставки откатывает объект из Storage', async () => {
    const { client, log } = makeArtifactClient({ failInsert: true });
    const res = await uploadGeneratedArtifact(client, base);
    expect(res.ok).toBe(false);
    expect(log.uploads).toHaveLength(1);
    expect(log.removes).toEqual(log.uploads);
  });
});

describe('ONIT-68: resolveGeneratedAttachments', () => {
  it('возвращает манифест только своих вложений и missing для чужих/неизвестных id', async () => {
    const { client, log } = makeArtifactClient({
      rows: [
        {
          id: 'att-1',
          filename: 'report.docx',
          mime_type: 'application/docx',
          size_bytes: 10,
          storage_path: 'ws-1/task-1/r.docx',
        },
        {
          id: 'att-2',
          filename: 'report.docx',
          mime_type: 'application/docx',
          size_bytes: 10,
          storage_path: 'ws-1/task-1/dup.docx',
        },
      ],
    });
    const res = await resolveGeneratedAttachments(client, {
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      ids: ['att-1', 'att-2', 'att-missing', 'att-1'],
    });

    expect(res.missing).toEqual(['att-missing']);
    expect(res.manifest).toEqual([
      {
        filename: 'report.docx',
        mime_type: 'application/docx',
        size_bytes: 10,
        storage_path: 'ws-1/task-1/r.docx',
      },
    ]);
    expect(log.filters).toContainEqual(['workspace_id', 'ws-1']);
    expect(log.filters).toContainEqual(['task_id', 'task-1']);
    expect(log.filters).toContainEqual(['execution_id', 'exec-1']);
  });
});

describe('ONIT-68: persistRunAttachments + existingManifest', () => {
  const makeSimpleClient = (existingFilenames: string[]) => {
    const uploaded: string[] = [];
    const inserted: Record<string, unknown>[] = [];
    const client = {
      storage: {
        from: () => ({
          upload: async (path: string) => {
            uploaded.push(path);
            return { error: null };
          },
          remove: async () => ({ error: null }),
        }),
      },
      from: () => ({
        select: () => ({ eq: async () => ({ data: existingFilenames.map((filename) => ({ filename })), error: null }) }),
        insert: async (row: Record<string, unknown>) => {
          inserted.push(row);
          return { error: null };
        },
      }),
    };
    return { client: client as never, uploaded, inserted };
  };

  it('дедуплицирует имена из манифеста и соблюдает общий лимит 5 файлов', async () => {
    const existingManifest = Array.from({ length: 4 }, (_, i) => ({
      filename: `f${i}.txt`,
      mime_type: 'text/plain',
      size_bytes: 1,
      storage_path: `ws-1/task-1/f${i}.txt`,
    }));
    const { client, uploaded, inserted } = makeSimpleClient([]);
    const raw = [
      { filename: 'f0.txt', content_base64: TEXT },
      { filename: 'e.txt', content_base64: TEXT },
      { filename: 'f.txt', content_base64: TEXT },
    ];
    const res = await persistRunAttachments(client, {
      ...baseOpts,
      raw,
      existingManifest,
    });

    expect(res.manifest.map((m) => m.filename)).toEqual(['e.txt']);
    expect(res.rejected).toEqual([
      { filename: 'f.txt', reason: 'more than 5 files total' },
    ]);
    expect(uploaded).toHaveLength(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].filename).toBe('e.txt');
  });
});

describe('cleanupUnsubmittedRuntimeAttachments', () => {
  it('удаляет незасабмиченные runtime-вложения и их объекты, сохраняя финальные и legacy', async () => {
    const { client, log } = makeArtifactClient({
      rows: [
        { id: 'att-final', filename: 'final.pptx', storage_path: 'ws-1/task-1/final.pptx' },
        { id: 'att-draft', filename: 'draft.pptx', storage_path: 'ws-1/task-1/draft.pptx' },
        { id: 'att-image', filename: 'cover.jpg', storage_path: 'ws-1/task-1/cover.jpg' },
        { id: 'att-legacy', filename: 'legacy.pdf', storage_path: 'ws-1/task-1/legacy.pdf' },
      ],
    });
    const res = await cleanupUnsubmittedRuntimeAttachments(client, {
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      keepIds: ['att-final'],
      keepFilenames: ['legacy.pdf'],
    });

    expect(res).toEqual({ removed: 2, storageFailed: 0 });
    expect(log.deletedIds).toEqual(['att-draft', 'att-image']);
    expect(log.removes).toEqual(['ws-1/task-1/draft.pptx', 'ws-1/task-1/cover.jpg']);
    expect(log.filters).toContainEqual(['workspace_id', 'ws-1']);
    expect(log.filters).toContainEqual(['task_id', 'task-1']);
    expect(log.filters).toContainEqual(['execution_id', 'exec-1']);
    expect(log.filters).toContainEqual(['source', 'hosted_runtime']);
  });

  it('ошибка удаления строк не трогает объекты в Storage', async () => {
    const { client, log } = makeArtifactClient({
      rows: [{ id: 'att-draft', filename: 'draft.pptx', storage_path: 'ws-1/task-1/draft.pptx' }],
      failDelete: true,
    });
    const res = await cleanupUnsubmittedRuntimeAttachments(client, {
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      keepIds: [],
    });

    expect(res).toMatchObject({ removed: 0, error: 'delete failed' });
    expect(log.removes).toEqual([]);
  });

  it('ошибка Storage после удаления строк возвращает storageFailed', async () => {
    const { client } = makeArtifactClient({
      rows: [{ id: 'att-draft', filename: 'draft.pptx', storage_path: 'ws-1/task-1/draft.pptx' }],
      failRemove: true,
    });
    const res = await cleanupUnsubmittedRuntimeAttachments(client, {
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      keepIds: [],
    });
    expect(res).toEqual({ removed: 1, storageFailed: 1 });
  });
});
