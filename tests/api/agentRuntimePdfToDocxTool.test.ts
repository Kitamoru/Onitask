// convert_pdf_to_docx: инструмент, CloudConvert layout, Tavily text fallback, таймауты.
import { describe, it, expect, vi } from 'vitest';
import * as docxLib from 'docx';
import JSZip from 'jszip';
import { renderDocxWithLib } from '../../supabase/functions/agent-runtime/docxBuilder';
import {
  analyzePdfBytes,
  createPdfToDocxConverter,
  pdfTextToDocxInput,
} from '../../supabase/functions/agent-runtime/pdfConversion';
import {
  createPdfToDocxTool,
  validateConvertPdfArgs,
} from '../../supabase/functions/agent-runtime/pdfToDocxTool';

const PDF_TEXT =
  '%PDF-1.4\n' +
  '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
  '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
  '3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n' +
  '%%EOF\n';
const pdfBytes = (extra = '') => new TextEncoder().encode(extra ? PDF_TEXT.replace('%%EOF', extra + '\n%%EOF') : PDF_TEXT);
const DOCX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7]);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const defaultRow = (over: Record<string, unknown> = {}) => ({
  id: 'att-pdf-1',
  filename: 'otchet.pdf',
  mime_type: 'application/pdf',
  size_bytes: 200,
  storage_path: 'ws-1/task-1/doc.pdf',
  ...over,
});

function makeCtx(options: {
  row?: Record<string, unknown> | null;
  bytes?: Uint8Array;
  signedUrl?: string | null;
  deadlineAt?: number;
} = {}) {
  const uploads: string[] = [];
  const inserts: Record<string, unknown>[] = [];
  const row = options.row === undefined ? defaultRow() : options.row;
  const bytes = options.bytes ?? pdfBytes();
  const client = {
    storage: {
      from: () => ({
        download: async () => ({ data: new Blob([bytes as unknown as BlobPart]), error: null }),
        createSignedUrl: async () => {
          if (options.signedUrl === null) return { data: null, error: { message: 'sign failed' } };
          return { data: { signedUrl: options.signedUrl ?? 'https://signed.test/doc.pdf' }, error: null };
        },
        upload: async (path: string) => {
          uploads.push(path);
          return { error: null };
        },
        remove: async () => ({ error: null }),
      }),
    },
    from: () => ({
      select: () => {
        const filters: Array<{ key: string; value: unknown }> = [];
        const chain: Record<string, unknown> = {};
        chain.eq = (key: string, value: unknown) => {
          filters.push({ key, value });
          return chain;
        };
        chain.maybeSingle = async () => {
          if (filters[0]?.key === 'execution_id') return { data: null, error: null };
          if (filters[0]?.key === 'id') return { data: row, error: null };
          return { data: null, error: null };
        };
        return chain;
      },
      insert: (insertRow: Record<string, unknown>) => {
        inserts.push(insertRow);
        return {
          select: () => ({
            single: async () => ({ data: { id: 'att-docx-1' }, error: null }),
          }),
        };
      },
    }),
  };
  return {
    ctx: {
      supabase: client,
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      runId: 'run-1',
      agentName: 'agent-1',
      baseUrl: 'https://example.test',
      apiKey: 'secret',
      uploadedBy: 'worker-1',
      ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
    },
    uploads,
    inserts,
  };
}

describe('convert_pdf_to_docx: валидация', () => {
  it('требует attachment_id и проверяет output_filename', () => {
    expect(validateConvertPdfArgs({ attachment_id: 'a' }).ok).toBe(true);
    expect(validateConvertPdfArgs({ attachment_id: ' a ', output_filename: 'out.docx' }).ok).toBe(true);
    expect(validateConvertPdfArgs({}).ok).toBe(false);
    expect(validateConvertPdfArgs({ attachment_id: '' }).ok).toBe(false);
    expect(validateConvertPdfArgs({ attachment_id: 'a', extra: 1 }).ok).toBe(false);
    expect(validateConvertPdfArgs({ attachment_id: 'a', output_filename: 'out.pdf' }).ok).toBe(false);
    expect(validateConvertPdfArgs({ attachment_id: 'a', output_filename: '../out.docx' }).ok).toBe(false);
    expect(
      validateConvertPdfArgs({ attachment_id: 'a', output_filename: 'x'.repeat(117) + '.docx' }).ok,
    ).toBe(false);
  });
});

describe('convert_pdf_to_docx: инструмент', () => {
  it('конвертирует PDF, сохраняет DOCX и возвращает attachment_id без storage_path', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const convert = vi.fn(async () => ({
      ok: true as const,
      bytes: DOCX_BYTES,
      mode: 'layout' as const,
      pages: 1,
      warnings: ['w'],
    }));
    const tool = createPdfToDocxTool({ convert: { convert } });
    const res = await tool.execute!(ctx as never, { attachment_id: 'att-pdf-1' });

    expect(res).toMatchObject({
      ok: true,
      attachment_id: 'att-docx-1',
      filename: 'otchet.docx',
      mode: 'layout',
      pages: 1,
      warnings: ['w'],
    });
    expect(convert).toHaveBeenCalledTimes(1);
    const arg = (convert.mock.calls[0] as unknown[])[0] as {
      filename: string;
      deadlineAt: number;
      createSignedUrl: () => Promise<string | null>;
    };
    expect(arg.filename).toBe('otchet.pdf');
    expect(typeof arg.deadlineAt).toBe('number');
    expect(await arg.createSignedUrl()).toBe('https://signed.test/doc.pdf');
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.docx$/);
    expect(inserts[0]).toMatchObject({
      filename: 'otchet.docx',
      source: 'hosted_runtime',
      author_type: 'agent',
      execution_id: 'exec-1',
    });
    expect(JSON.stringify(res)).not.toContain('storage_path');
    expect(JSON.stringify(res)).not.toContain('signed.test');
  });

  it('учитывает output_filename и сообщает needs_ocr без загрузки файла', async () => {
    const { ctx, uploads } = makeCtx();
    const okTool = createPdfToDocxTool({
      convert: { convert: async () => ({ ok: true, bytes: DOCX_BYTES, mode: 'text', warnings: ['text'] }) },
    });
    const okRes = await okTool.execute!(ctx as never, {
      attachment_id: 'att-pdf-1',
      output_filename: 'перевод.docx',
    });
    expect(okRes).toMatchObject({
      ok: true,
      filename: 'перевод.docx',
      mode: 'text',
      warnings: ['text'],
    });

    const uploadedBefore = uploads.length;
    const failTool = createPdfToDocxTool({
      convert: {
        convert: async () => ({
          ok: false,
          error: 'needs_ocr',
          message: 'PDF не содержит текстового слоя (похоже на скан); OCR в v1 не поддерживается.',
        }),
      },
    });
    const failRes = await failTool.execute!(ctx as never, { attachment_id: 'att-pdf-1' });
    expect(failRes).toMatchObject({ ok: false, error: 'needs_ocr' });
    expect(uploads.length).toBe(uploadedBefore);
  });

  it('проверяет tenancy/поиск, тип, размер и структуру PDF до конвертации', async () => {
    const convert = vi.fn(async () => ({ ok: true as const, bytes: DOCX_BYTES, mode: 'text' as const }));
    const tool = createPdfToDocxTool({ convert: { convert } });

    const missing = await tool.execute!(makeCtx({ row: null }).ctx as never, { attachment_id: 'att-pdf-1' });
    expect(missing).toMatchObject({ ok: false, error: 'attachment_not_found' });

    const notPdf = await tool.execute!(
      makeCtx({ row: defaultRow({ filename: 'doc.txt', mime_type: 'text/plain' }) }).ctx as never,
      { attachment_id: 'att-pdf-1' },
    );
    expect(notPdf).toMatchObject({ ok: false, error: 'not_pdf' });

    const tooLarge = await tool.execute!(
      makeCtx({ row: defaultRow({ size_bytes: 10 * 1024 * 1024 + 1 }) }).ctx as never,
      { attachment_id: 'att-pdf-1' },
    );
    expect(tooLarge).toMatchObject({ ok: false, error: 'too_large' });

    const badMagic = await tool.execute!(
      makeCtx({ bytes: new TextEncoder().encode('not a pdf') }).ctx as never,
      { attachment_id: 'att-pdf-1' },
    );
    expect(badMagic).toMatchObject({ ok: false, error: 'pdf_corrupt' });

    const encrypted = await tool.execute!(
      makeCtx({ bytes: pdfBytes('/Encrypt 5 0 R') }).ctx as never,
      { attachment_id: 'att-pdf-1' },
    );
    expect(encrypted).toMatchObject({ ok: false, error: 'pdf_encrypted' });

    const manyPages = await tool.execute!(
      makeCtx({ bytes: pdfBytes('/Pages /Count 51') }).ctx as never,
      { attachment_id: 'att-pdf-1' },
    );
    expect(manyPages).toMatchObject({ ok: false, error: 'pdf_too_many_pages' });

    expect(convert).not.toHaveBeenCalled();
  });

  it('не стартует при остатке <2 с и обрывает зависшую конвертацию по дедлайну', async () => {
    const late = makeCtx({ deadlineAt: 1500 });
    const convertLate = vi.fn(async () => ({ ok: true as const, bytes: DOCX_BYTES, mode: 'text' as const }));
    const lateTool = createPdfToDocxTool({ convert: { convert: convertLate }, now: () => 0 });
    const blocked = await lateTool.execute!(late.ctx as never, { attachment_id: 'att-pdf-1' });
    expect(blocked).toMatchObject({ ok: false, error: 'conversion_timeout' });
    expect(convertLate).not.toHaveBeenCalled();

    const hanging = makeCtx({ deadlineAt: Date.now() + 2000 + 40 });
    const hangTool = createPdfToDocxTool({
      convert: { convert: () => new Promise(() => {}) },
    });
    const started = Date.now();
    const res = await hangTool.execute!(hanging.ctx as never, { attachment_id: 'att-pdf-1' });
    expect(res).toMatchObject({ ok: false, error: 'conversion_timeout' });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('pdfConversion: анализ и текст', () => {
  it('analyzePdfBytes ловит сигнатуру, шифрование, EOF и число страниц', () => {
    expect(analyzePdfBytes(pdfBytes())).toMatchObject({ ok: true, pages: 1 });
    expect(analyzePdfBytes(new TextEncoder().encode('nope'))).toMatchObject({ ok: false, error: 'pdf_corrupt' });
    expect(analyzePdfBytes(pdfBytes('/Encrypt << /Filter /StdCF >>'))).toMatchObject({
      ok: false,
      error: 'pdf_encrypted',
    });
    const truncated = new TextEncoder().encode('%PDF-1.4\n1 0 obj << >>\n');
    expect(analyzePdfBytes(truncated)).toMatchObject({ ok: false, error: 'pdf_corrupt' });
    expect(analyzePdfBytes(pdfBytes('/Pages /Count 51'))).toMatchObject({
      ok: false,
      error: 'pdf_too_many_pages',
    });
  });

  it('pdfTextToDocxInput разбирает заголовки, абзацы и списки', () => {
    const input = pdfTextToDocxInput(
      '# Раздел 1\n\nПервый абзац\nпродолжение.\n\n- Пункт A\n- Пункт B\n\n## Раздел 2\nВторой абзац.',
      'otchet.pdf',
    );
    expect(input.title).toBe('otchet');
    expect(input.sections).toHaveLength(2);
    expect(input.sections[0]).toMatchObject({
      heading: 'Раздел 1',
      paragraphs: ['Первый абзац продолжение.'],
      bullets: ['Пункт A', 'Пункт B'],
    });
    expect(input.sections[1]).toMatchObject({
      heading: 'Раздел 2',
      paragraphs: ['Второй абзац.'],
    });
  });
});

describe('pdfConversion: текстовый fallback Tavily + DOCX', () => {
  const longText =
    '# Заголовок раздела\n\n' +
    'Первый абзац с достаточно длинным текстом для проверки конвертации PDF в документ Word.\n\n' +
    '- Пункт первый\n- Пункт второй\n\n' +
    'Финальный абзац документа, чтобы суммарный объём текста превысил порог скана.';

  it('извлекает текст через Tavily и собирает реальный DOCX', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { results: [{ url: 'https://signed.test/doc.pdf', raw_content: longText }] }),
    );
    const createSignedUrl = vi.fn(async () => 'https://signed.test/doc.pdf');
    const converter = createPdfToDocxConverter({
      env: { TAVILY_API_KEY: 'tvly-test' },
      fetchImpl: fetchImpl as never,
      renderDocx: (input) => renderDocxWithLib(docxLib as never, input),
    });
    const res = await converter.convert({
      bytes: pdfBytes(),
      filename: 'otchet.pdf',
      createSignedUrl,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe('text');
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl.mock.calls[0] as unknown) as [string, RequestInit];
    expect(url).toBe('https://api.tavily.com/extract');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tvly-test');
    expect(JSON.parse(String(init.body))).toEqual({
      urls: ['https://signed.test/doc.pdf'],
      extract_depth: 'basic',
      format: 'markdown',
    });
    expect(res.bytes[0]).toBe(0x50);
    expect(res.bytes[1]).toBe(0x4b);
    const zip = await JSZip.loadAsync(res.bytes);
    const documentXml = (await zip.file('word/document.xml')?.async('string')) ?? '';
    expect(documentXml).toContain('Заголовок раздела');
    expect(documentXml).toContain('Первый абзац');
    expect(documentXml).toContain('Пункт первый');
    expect(documentXml).toContain('Финальный абзац');
  });

  it('скан без текста → needs_ocr, HTTP-ошибка → conversion_failed, abort → conversion_timeout', async () => {
    const scanConverter = createPdfToDocxConverter({
      env: { TAVILY_API_KEY: 't' },
      fetchImpl: (async () =>
        jsonResponse(200, { results: [{ raw_content: '  мало  ' }] })) as never,
      renderDocx: async () => DOCX_BYTES,
    });
    expect(
      await scanConverter.convert({
        bytes: pdfBytes(),
        filename: 'scan.pdf',
        createSignedUrl: async () => 'https://signed.test/scan.pdf',
      }),
    ).toMatchObject({ ok: false, error: 'needs_ocr' });

    const httpConverter = createPdfToDocxConverter({
      env: { TAVILY_API_KEY: 't' },
      fetchImpl: (async () => new Response('denied', { status: 401 })) as never,
      renderDocx: async () => DOCX_BYTES,
    });
    expect(
      await httpConverter.convert({
        bytes: pdfBytes(),
        filename: 'a.pdf',
        createSignedUrl: async () => 'https://signed.test/a.pdf',
      }),
    ).toMatchObject({ ok: false, error: 'conversion_failed' });

    const abortFetch = vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    const abortConverter = createPdfToDocxConverter({
      env: { TAVILY_API_KEY: 't' },
      fetchImpl: abortFetch as never,
      renderDocx: async () => DOCX_BYTES,
    });
    expect(
      await abortConverter.convert({
        bytes: pdfBytes(),
        filename: 'a.pdf',
        createSignedUrl: async () => 'https://signed.test/a.pdf',
      }),
    ).toMatchObject({ ok: false, error: 'conversion_timeout' });

    const expiredFetch = vi.fn(async () => jsonResponse(200, { results: [] }));
    const expiredConverter = createPdfToDocxConverter({
      env: { TAVILY_API_KEY: 't' },
      now: () => 1000,
      fetchImpl: expiredFetch as never,
      renderDocx: async () => DOCX_BYTES,
    });
    const expired = await expiredConverter.convert({
      bytes: pdfBytes(),
      filename: 'a.pdf',
      deadlineAt: 500,
      createSignedUrl: async () => 'https://signed.test/a.pdf',
    });
    expect(expired).toMatchObject({ ok: false, error: 'conversion_timeout' });
    expect(expiredFetch).not.toHaveBeenCalled();
  });
});

describe('pdfConversion: CloudConvert layout', () => {
  it('проходит job → upload → poll → download и возвращает mode=layout', async () => {
    let uploadedForm: FormData | null = null;
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      urls.push(url);
      if (url === 'https://api.cloudconvert.com/v2/jobs') {
        expect(init.method).toBe('POST');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cc-key');
        const body = JSON.parse(String(init.body));
        expect(body.tasks['import-pdf'].operation).toBe('import/upload');
        expect(body.tasks['convert-docx']).toMatchObject({
          operation: 'convert',
          input: 'import-pdf',
          input_format: 'pdf',
          output_format: 'docx',
        });
        return jsonResponse(200, {
          data: {
            id: 'job-1',
            status: 'waiting',
            tasks: [
              {
                name: 'import-pdf',
                operation: 'import/upload',
                result: { form: { url: 'https://upload.cc.test/form', parameters: { key: 'abc' } } },
              },
            ],
          },
        });
      }
      if (url === 'https://upload.cc.test/form') {
        expect(init.method).toBe('POST');
        uploadedForm = init.body as FormData;
        return new Response(null, { status: 201 });
      }
      if (url === 'https://api.cloudconvert.com/v2/jobs/job-1?include=tasks') {
        return jsonResponse(200, {
          data: {
            id: 'job-1',
            status: 'finished',
            tasks: [
              {
                name: 'export-docx',
                operation: 'export/url',
                result: { files: [{ url: 'https://files.cc.test/out.docx' }] },
              },
            ],
          },
        });
      }
      if (url === 'https://files.cc.test/out.docx') {
        return new Response(DOCX_BYTES, { status: 200 });
      }
      throw new Error('unexpected url ' + url);
    });

    const converter = createPdfToDocxConverter({
      env: { CLOUDCONVERT_API_KEY: 'cc-key', TAVILY_API_KEY: 'tvly' },
      fetchImpl: fetchImpl as never,
      renderDocx: async () => DOCX_BYTES,
    });
    const res = await converter.convert({
      bytes: pdfBytes(),
      filename: 'doc.pdf',
      deadlineAt: Date.now() + 40_000,
      createSignedUrl: async () => 'https://signed.test/doc.pdf',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe('layout');
    expect(Buffer.compare(Buffer.from(res.bytes), Buffer.from(DOCX_BYTES))).toBe(0);
    expect(uploadedForm).not.toBeNull();
    const form = uploadedForm as unknown as FormData;
    expect(form.get('key')).toBe('abc');
    expect(form.get('file')).toBeTruthy();
    expect(urls.filter((url) => url.includes('tavily'))).toEqual([]);
  });

  it('при ошибке CloudConvert откатывается на текстовый режим', async () => {
    const longText =
      'Достаточно длинный текст документа для успешной текстовой конвертации без вёрстки. ' +
      'Он превышает минимальный порог скана и должен попасть в DOCX целиком.';
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      if (url === 'https://api.cloudconvert.com/v2/jobs') {
        return new Response('down', { status: 500 });
      }
      if (url === 'https://api.tavily.com/extract') {
        return jsonResponse(200, { results: [{ raw_content: longText }] });
      }
      throw new Error('unexpected url ' + url);
    });
    const converter = createPdfToDocxConverter({
      env: { CLOUDCONVERT_API_KEY: 'cc-key', TAVILY_API_KEY: 'tvly' },
      fetchImpl: fetchImpl as never,
      renderDocx: async () => DOCX_BYTES,
    });
    const res = await converter.convert({
      bytes: pdfBytes(),
      filename: 'doc.pdf',
      deadlineAt: Date.now() + 40_000,
      createSignedUrl: async () => 'https://signed.test/doc.pdf',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe('text');
    expect(res.warnings).toContain('layout conversion unavailable; used text fallback');
    expect(urls.some((url) => url.includes('cloudconvert'))).toBe(true);
    expect(urls).toContain('https://api.tavily.com/extract');
  });

  it('укладывается в дедлайн polling и возвращает conversion_timeout', async () => {
    let time = 0;
    const wait = vi.fn(async () => {
      time += 10_000;
    });
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === 'https://api.cloudconvert.com/v2/jobs') {
        return jsonResponse(200, {
          data: {
            id: 'job-1',
            status: 'waiting',
            tasks: [
              {
                name: 'import-pdf',
                operation: 'import/upload',
                result: { form: { url: 'https://upload.cc.test/form', parameters: {} } },
              },
            ],
          },
        });
      }
      if (url === 'https://upload.cc.test/form') return new Response(null, { status: 201 });
      if (url.includes('/jobs/job-1')) {
        return jsonResponse(200, { data: { id: 'job-1', status: 'processing', tasks: [] } });
      }
      throw new Error('unexpected url ' + url);
    });
    const converter = createPdfToDocxConverter({
      env: { CLOUDCONVERT_API_KEY: 'cc-key' },
      fetchImpl: fetchImpl as never,
      now: () => time,
      wait,
      renderDocx: async () => DOCX_BYTES,
    });
    const res = await converter.convert({
      bytes: pdfBytes(),
      filename: 'doc.pdf',
      deadlineAt: 25_000,
      createSignedUrl: async () => 'https://signed.test/doc.pdf',
    });
    expect(res).toMatchObject({ ok: false, error: 'conversion_timeout' });
    expect(wait).toHaveBeenCalled();
  });
});
