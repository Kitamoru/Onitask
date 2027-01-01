// PPTX v2: валидация layout'ов, реальный рендер, изображения и таймауты.
import { describe, it, expect, vi } from 'vitest';
import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';
import {
  CREATE_PPTX_PARAMETERS,
  createPptxTool,
  validateCreatePptxArgs,
} from '../../supabase/functions/agent-runtime/pptxTools';
import { renderPptxWithLib } from '../../supabase/functions/agent-runtime/pptxBuilder';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_BASE64, 'base64'));
const PNG_DATA_URI = 'data:image/png;base64,' + PNG_BASE64;

const baseArgs = (over: Record<string, unknown> = {}) => ({
  title: 'Сорта мандаринов',
  filename: 'mandarins.pptx',
  slides: [{ heading: 'Обзор', bullets: ['Сладкие', 'Кислые'] }],
  ...over,
});

function makeCtx(deadlineAt?: number) {
  const uploads: string[] = [];
  const inserts: Record<string, unknown>[] = [];
  const rows: Record<string, Record<string, unknown>> = {};
  const files: Record<string, Uint8Array> = {};
  const client = {
    storage: {
      from: () => ({
        upload: async (path: string) => {
          uploads.push(path);
          return { error: null };
        },
        remove: async () => ({ error: null }),
        download: async (path: string) => {
          const bytes = files[path];
          if (!bytes) return { data: null, error: { message: 'not found' } };
          return { data: new Blob([bytes as unknown as BlobPart]), error: null };
        },
      }),
    },
    from: (_table: string) => ({
      select: (columns: string) => {
        const filters: Record<string, unknown> = {};
        const chain: Record<string, unknown> = {};
        chain.eq = (key: string, value: unknown) => {
          filters[key] = value;
          return chain;
        };
        chain.maybeSingle = async () => {
          if (String(columns).includes('filename')) return { data: null, error: null };
          const row = rows[String(filters.id)];
          return { data: row ?? null, error: null };
        };
        return chain;
      },
      insert: (row: Record<string, unknown>) => {
        inserts.push(row);
        return {
          select: () => ({
            single: async () => ({ data: { id: 'att-pptx-v2' }, error: null }),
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
      ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    },
    uploads,
    inserts,
    rows,
    files,
  };
}

describe('create_pptx v2: схема и валидация', () => {
  it('схема v2 содержит темы, brand и layout-поля', () => {
    expect(CREATE_PPTX_PARAMETERS.additionalProperties).toBe(false);
    expect(CREATE_PPTX_PARAMETERS.properties.theme.enum).toEqual([
      'light-corporate',
      'dark-tech',
      'warm-minimal',
      'accent-vivid',
    ]);
    const slideProps = CREATE_PPTX_PARAMETERS.properties.slides.items.properties;
    expect(slideProps.layout.enum).toContain('table');
    expect(slideProps.layout.enum).toContain('chart');
    expect(slideProps.table.additionalProperties).toBe(false);
    expect(slideProps.chart.additionalProperties).toBe(false);
    expect(slideProps.notes.maxLength).toBe(1000);
  });

  it('принимает тему, brand, таблицы, графики, колонки и изображения', () => {
    const res = validateCreatePptxArgs({
      title: 'Отчёт',
      subtitle: 'Квартал',
      filename: 'report.pptx',
      theme: 'dark-tech',
      brand: { primary_color: 'aabbcc', accent_color: '112233', logo_attachment_id: 'logo-1' },
      slides: [
        { layout: 'section', heading: 'Раздел' },
        {
          layout: 'two-column',
          heading: 'Сравнение',
          columns: [
            { heading: 'А', bullets: ['один'] },
            { heading: 'Б', bullets: ['два'] },
          ],
        },
        {
          layout: 'table',
          heading: 'Таблица',
          table: { headers: ['Сорт', 'Цена'], rows: [['Мандарин', 120]], caption: 'Цены' },
        },
        {
          layout: 'chart',
          heading: 'График',
          chart: {
            type: 'bar',
            title: 'Продажи',
            labels: ['Q1', 'Q2'],
            series: [{ name: '2026', values: [10, 20] }],
          },
        },
        {
          layout: 'image-right',
          heading: 'Фото',
          bullets: [{ text: 'Тезис', level: 1 }],
          image: { attachment_id: 'img-1', alt: 'Фото', caption: 'Подпись', fit: 'cover' },
          notes: 'Заметка',
        },
        { layout: 'quote', heading: 'Цитата', subheading: 'Автор' },
        { layout: 'image-full', heading: 'Обложка', image: { url: 'https://example.com/a.png' } },
        { layout: 'closing', heading: 'Конец' },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.theme).toBe('dark-tech');
    expect(res.value.subtitle).toBe('Квартал');
    expect(res.value.brand).toMatchObject({
      primary_color: 'AABBCC',
      accent_color: '112233',
      logo_attachment_id: 'logo-1',
    });
    expect(res.value.slides).toHaveLength(8);
    expect(res.value.slides[4].bullets).toEqual([{ text: 'Тезис', level: 1 }]);
    expect(res.value.slides[5].layout).toBe('quote');
  });

  it('выводит layout из структуры, если он не указан, и отклоняет неоднозначность', () => {
    const inferred = validateCreatePptxArgs(
      baseArgs({
        slides: [
          {
            heading: 'Продажи',
            table: { headers: ['A'], rows: [['1']] },
          },
        ],
      }),
    );
    expect(inferred.ok).toBe(true);
    if (inferred.ok) expect(inferred.value.slides[0].layout).toBe('table');

    const ambiguous = validateCreatePptxArgs(
      baseArgs({
        slides: [
          {
            heading: 'Всё сразу',
            table: { headers: ['A'], rows: [['1']] },
            chart: { type: 'bar', labels: ['a'], series: [{ name: 's', values: [1] }] },
          },
        ],
      }),
    );
    expect(ambiguous.ok).toBe(false);
  });

  it('отклоняет неверные layout-поля и превышения лимитов', () => {
    const tableSlide = {
      layout: 'table',
      heading: 'T',
      table: { headers: ['A'], rows: [['1']] },
    };
    const chartSlide = {
      layout: 'chart',
      heading: 'C',
      chart: { type: 'bar', labels: ['a'], series: [{ name: 's', values: [1] }] },
    };
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'table', heading: 'T' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'chart', heading: 'C' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'two-column', heading: 'K' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'image-right', heading: 'I' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'section' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'quote' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ ...tableSlide, bullets: ['x'] }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ theme: 'neon' })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ brand: { primary_color: 'fff' } })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ brand: { accent_color: '#112233' } })).ok).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'table',
              table: { headers: Array.from({ length: 9 }, (_, i) => 'H' + i), rows: [Array(1).fill('x')] },
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'table',
              table: { headers: ['A', 'B'], rows: [['только одна ячейка']] },
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'table',
              table: {
                headers: ['A'],
                rows: Array.from({ length: 16 }, () => ['x']),
              },
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'chart',
              chart: {
                type: 'line',
                labels: ['a', 'b'],
                series: [{ name: 's', values: [1] }],
              },
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'chart',
              chart: {
                type: 'pie',
                labels: Array.from({ length: 13 }, (_, i) => 'L' + i),
                series: [{ name: 's', values: [1] }],
              },
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'image-right',
              heading: 'I',
              image: { attachment_id: 'a', url: 'https://example.com/a.png' },
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [{ layout: 'image-right', heading: 'I', image: { url: 'http://example.com/a.png' } }],
        }),
      ).ok,
    ).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ heading: 'x', notes: 'n'.repeat(1001) }] })).ok).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({ slides: [{ heading: 'x', bullets: [{ text: 'a', level: 3 }] }] }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: Array.from({ length: 7 }, () => ({
            layout: 'image-full',
            image: { url: 'https://example.com/a.png' },
          })),
        }),
      ).ok,
    ).toBe(false);
  });
});

describe('create_pptx v2: реальный рендер', () => {
  it('рендерит тему, таблицу, график, заметки, колонки и изображения в валидный pptx', async () => {
    const input = {
      title: 'Сорта мандаринов',
      subtitle: 'Обзор 2026',
      filename: 'mandarins.pptx',
      theme: 'dark-tech',
      brand: { primary_color: 'AABBCC', accent_color: '445566' },
      slides: [
        { layout: 'section', heading: 'Раздел 1', notes: 'Заметка раздела' },
        {
          layout: 'two-column',
          heading: 'Сравнение',
          columns: [
            { heading: 'А', bullets: ['Плюс'] },
            { heading: 'Б', bullets: ['Минус'] },
          ],
        },
        {
          layout: 'table',
          heading: 'Цифры',
          table: {
            headers: ['Сорт', 'Цена'],
            rows: [
              ['Мандарин', 120],
              ['Апельсин', 90],
            ],
            caption: 'Цены за кг',
          },
        },
        {
          layout: 'chart',
          heading: 'Динамика',
          chart: {
            type: 'line',
            title: 'Продажи',
            labels: ['Q1', 'Q2'],
            series: [{ name: '2026', values: [10, 20] }],
          },
        },
        { layout: 'quote', heading: 'Цитата', subheading: 'Автор' },
        {
          layout: 'image-right',
          heading: 'Фото',
          bullets: ['Тезис'],
          image: { attachment_id: 'att-1', caption: 'Подпись' },
        },
        { layout: 'image-full', heading: 'Финал', image: { attachment_id: 'att-2' } },
        { layout: 'closing', heading: 'Спасибо' },
      ],
      logoDataUri: PNG_DATA_URI,
      slideImages: { 5: PNG_DATA_URI, 6: PNG_DATA_URI },
    };

    const bytes = await renderPptxWithLib(PptxGenJS as never, input as never);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes.length).toBeLessThanOrEqual(10 * 1024 * 1024);

    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slideFiles.length).toBe(9); // обложка + 8 слайдов

    const slideXml: string[] = [];
    for (const name of slideFiles) {
      slideXml.push((await zip.file(name)?.async('string')) ?? '');
    }
    const allSlides = slideXml.join('\n');
    expect(allSlides).toContain('Сорта мандаринов');
    expect(allSlides).toContain('Раздел 1');
    expect(allSlides).toContain('Мандарин');
    expect(allSlides).toContain('Цены за кг');
    expect(allSlides).toContain('Цитата');
    expect(allSlides).toContain('Спасибо');
    expect(allSlides).toContain('0B1020');
    expect(allSlides).toContain('AABBCC');

    const notesFiles = Object.keys(zip.files).filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name));
    expect(notesFiles.length).toBeGreaterThan(0);
    const notesXml = (await Promise.all(notesFiles.map((name) => zip.file(name)!.async('string')))).join('\n');
    expect(notesXml).toContain('Заметка раздела');

    expect(Object.keys(zip.files).some((name) => /^ppt\/charts\/chart\d+\.xml$/.test(name))).toBe(true);
    expect(Object.keys(zip.files).some((name) => /^ppt\/media\//.test(name))).toBe(true);
  });
});

describe('create_pptx v2: изображения и таймауты', () => {
  it('подставляет attachment_id и логотип как data URI, не возвращая storage_path', async () => {
    const { ctx, rows, files, uploads } = makeCtx();
    rows['img-1'] = {
      id: 'img-1',
      mime_type: 'image/png',
      size_bytes: PNG_BYTES.length,
      storage_path: 'ws-1/task-1/img.png',
    };
    rows['logo-1'] = {
      id: 'logo-1',
      mime_type: 'image/png',
      size_bytes: PNG_BYTES.length,
      storage_path: 'ws-1/task-1/logo.png',
    };
    files['ws-1/task-1/img.png'] = PNG_BYTES;
    files['ws-1/task-1/logo.png'] = PNG_BYTES;

    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]));
    const tool = createPptxTool({ render });
    const res = await tool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      brand: { logo_attachment_id: 'logo-1' },
      slides: [
        {
          layout: 'image-right',
          heading: 'H',
          bullets: ['B'],
          image: { attachment_id: 'img-1', caption: 'C' },
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-pptx-v2');
    expect(uploads).toHaveLength(1);
    expect(render).toHaveBeenCalledTimes(1);
    const buildInput = (render.mock.calls[0] as unknown[])[0] as {
      logoDataUri?: string;
      slideImages?: Record<number, string>;
    };
    expect(buildInput.logoDataUri).toBe(PNG_DATA_URI);
    expect(buildInput.slideImages?.[0]).toBe(PNG_DATA_URI);
    expect(JSON.stringify(res)).not.toContain('storage_path');
    expect(JSON.stringify(res)).not.toContain('ws-1/task-1');
  });

  it('загружает https-URL изображения с проверкой DNS', async () => {
    const { ctx } = makeCtx();
    const fetchImpl = vi.fn(async () =>
      new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
    );
    const resolveHosts = vi.fn(async () => ['93.184.216.34']);
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    const tool = createPptxTool({ render, fetchPinnedImpl: fetchImpl as never, resolveHosts });
    const res = await tool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      slides: [{ layout: 'image-full', image: { url: 'https://example.com/photo.png' } }],
    });
    expect(res.ok).toBe(true);
    expect(resolveHosts).toHaveBeenCalledWith('example.com');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[0] as unknown[])[2]).toEqual(['93.184.216.34']);
    const buildInput = (render.mock.calls[0] as unknown[])[0] as { slideImages?: Record<number, string> };
    expect(buildInput.slideImages?.[0]).toBe(PNG_DATA_URI);
  });

  it('блокирует приватные literal/DNS адреса и не ходит в сеть', async () => {
    const { ctx } = makeCtx();
    const fetchImpl = vi.fn(async () =>
      new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
    );
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    const literalTool = createPptxTool({ render, fetchPinnedImpl: fetchImpl as never });
    const literal = await literalTool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      slides: [{ layout: 'image-full', image: { url: 'https://127.0.0.1/photo.png' } }],
    });
    expect(literal).toMatchObject({ ok: false, error: 'image_failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();

    const dnsTool = createPptxTool({
      render,
      fetchPinnedImpl: fetchImpl as never,
      resolveHosts: async () => ['10.0.0.5'],
    });
    const dns = await dnsTool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      slides: [{ layout: 'image-full', image: { url: 'https://intranet.example/photo.png' } }],
    });
    expect(dns).toMatchObject({ ok: false, error: 'image_failed' });
    expect(String(dns.message)).toMatch(/локальный или приватный/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('возвращает image_failed при отсутствии вложения, сетевой ошибке и превышении размера', async () => {
    const { ctx, rows, files } = makeCtx();
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    const tool = createPptxTool({ render });
    const missing = await tool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      slides: [{ layout: 'image-full', image: { attachment_id: 'nope' } }],
    });
    expect(missing).toMatchObject({ ok: false, error: 'image_failed' });
    expect(render).not.toHaveBeenCalled();

    rows['big'] = {
      id: 'big',
      mime_type: 'image/png',
      size_bytes: 100,
      storage_path: 'ws-1/task-1/big.png',
    };
    files['ws-1/task-1/big.png'] = new Uint8Array(2 * 1024 * 1024 + 1);
    const big = await tool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      slides: [{ layout: 'image-full', image: { attachment_id: 'big' } }],
    });
    expect(big).toMatchObject({ ok: false, error: 'image_failed' });
    expect(String(big.message)).toMatch(/2 МБ/);

    const networkTool = createPptxTool({
      render,
      fetchPinnedImpl: (async () => {
        throw new TypeError('network down');
      }) as never,
      resolveHosts: async () => ['93.184.216.34'],
    });
    const failed = await networkTool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      slides: [{ layout: 'image-full', image: { url: 'https://example.com/a.png' } }],
    });
    expect(failed).toMatchObject({ ok: false, error: 'image_failed' });
    expect(render).not.toHaveBeenCalled();
  });

  it('не стартует при остатке бюджета меньше 2 секунд', async () => {
    const { ctx } = makeCtx(1500);
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    const tool = createPptxTool({ render, now: () => 0 });
    const res = await tool.execute!(ctx as never, baseArgs());
    expect(res).toMatchObject({ ok: false, error: 'timeout' });
    expect(render).not.toHaveBeenCalled();
  });
});
