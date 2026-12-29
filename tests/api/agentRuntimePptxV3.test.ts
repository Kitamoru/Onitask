// PPTX v3: мастера, пресеты, автоподбор текста, cover.image и image sizing.
import { describe, it, expect, vi } from 'vitest';
import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';
import {
  CREATE_PPTX_PARAMETERS,
  createPptxTool,
  validateCreatePptxArgs,
} from '../../supabase/functions/agent-runtime/pptxTools';
import { renderPptxWithLib } from '../../supabase/functions/agent-runtime/pptxBuilder';
import { fitFontSize, readDataUriDimensions } from '../../supabase/functions/agent-runtime/pptxLayouts';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_BASE64, 'base64'));
const PNG_DATA_URI = 'data:image/png;base64,' + PNG_BASE64;

const baseArgs = (over: Record<string, unknown> = {}) => ({
  title: 'Сорта мандаринов',
  filename: 'mandarins-v3.pptx',
  slides: [{ heading: 'Обзор', bullets: ['Сладкие', 'Кислые'] }],
  ...over,
});

function makeCtx(deadlineAt?: number) {
  const uploads: string[] = [];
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
    from: () => ({
      select: (columns: string) => {
        const filters: Record<string, unknown> = {};
        const chain: Record<string, unknown> = {};
        chain.eq = (key: string, value: unknown) => {
          filters[key] = value;
          return chain;
        };
        chain.maybeSingle = async () => {
          if (String(columns).includes('filename')) return { data: null, error: null };
          return { data: rows[String(filters.id)] ?? null, error: null };
        };
        return chain;
      },
      insert: () => ({
        select: () => ({ single: async () => ({ data: { id: 'att-v3' }, error: null }) }),
      }),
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
    rows,
    files,
  };
}

describe('create_pptx v3: схема и валидация', () => {
  it('схема содержит новые пресеты, metrics/steps и cover', () => {
    const slideProps = CREATE_PPTX_PARAMETERS.properties.slides.items.properties;
    expect(slideProps.layout.enum).toEqual(
      expect.arrayContaining(['comparison', 'kpi', 'process', 'table', 'chart']),
    );
    expect(slideProps.metrics.maxItems).toBe(4);
    expect(slideProps.steps.maxItems).toBe(5);
    expect(CREATE_PPTX_PARAMETERS.properties.cover.additionalProperties).toBe(false);
  });

  it('принимает comparison, kpi, process, числовые метрики и cover.image', () => {
    const res = validateCreatePptxArgs({
      title: 'Отчёт',
      filename: 'report.pptx',
      theme: 'dark-tech',
      cover: { image: { attachment_id: 'cover-1', fit: 'cover' } },
      slides: [
        {
          layout: 'kpi',
          heading: 'Метрики',
          metrics: [
            { label: 'Цена', value: '120–180 ₽', hint: 'за кг', icon: 'card' },
            { label: 'Сортов', value: 5, icon: 'chart' },
          ],
        },
        {
          layout: 'process',
          heading: 'Выбор',
          steps: [
            { title: 'Осмотреть', text: 'Кожура упругая' },
            { title: 'Купить' },
          ],
        },
        {
          layout: 'comparison',
          heading: 'Сравнение',
          columns: [
            { heading: 'Сатины', bullets: ['Сладкие'], icon: 'check' },
            { heading: 'Тангарины', bullets: ['Кислые'], icon: 'scale' },
          ],
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.cover?.image?.attachment_id).toBe('cover-1');
    expect(res.value.slides[0].metrics).toEqual([
      { label: 'Цена', value: '120–180 ₽', hint: 'за кг', icon: 'card' },
      { label: 'Сортов', value: '5', icon: 'chart' },
    ]);
    expect(res.value.slides[1].steps).toHaveLength(2);
    expect(res.value.slides[2].layout).toBe('comparison');
    expect(res.value.slides[2].columns?.[1].icon).toBe('scale');
  });

  it('выводит kpi/process из metrics/steps, если layout не указан', () => {
    const kpi = validateCreatePptxArgs(
      baseArgs({
        slides: [
          {
            heading: 'Цифры',
            metrics: [{ label: 'A', value: '1' }, { label: 'B', value: '2' }],
          },
        ],
      }),
    );
    expect(kpi.ok).toBe(true);
    if (kpi.ok) expect(kpi.value.slides[0].layout).toBe('kpi');

    const process = validateCreatePptxArgs(
      baseArgs({ slides: [{ heading: 'Шаги', steps: [{ title: 'Первый' }] }] }),
    );
    expect(process.ok).toBe(true);
    if (process.ok) expect(process.value.slides[0].layout).toBe('process');

    const ambiguous = validateCreatePptxArgs(
      baseArgs({
        slides: [
          {
            heading: 'Всё',
            metrics: [{ label: 'A', value: '1' }],
            steps: [{ title: 'Шаг' }],
          },
        ],
      }),
    );
    expect(ambiguous.ok).toBe(false);
  });

  it('отклоняет неполные/переполненные пресеты и cover', () => {
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'kpi', heading: 'K' }] })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ slides: [{ layout: 'process', heading: 'P' }] })).ok).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            {
              layout: 'kpi',
              metrics: Array.from({ length: 5 }, (_, i) => ({ label: 'L' + i, value: '' + i })),
            },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({ slides: [{ layout: 'kpi', metrics: [{ label: 'A' }] }] }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [{ layout: 'kpi', metrics: [{ label: 'A', value: 'x'.repeat(25) }] }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [
            { layout: 'process', steps: Array.from({ length: 6 }, (_, i) => ({ title: 'S' + i })) },
          ],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({ slides: [{ layout: 'process', steps: [{ title: 'x', text: 't'.repeat(221) }] }] }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          slides: [{ layout: 'comparison', heading: 'C', bullets: ['x'] }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({ slides: [{ layout: 'closing', heading: 'Вывод', bullets: ['Итог'] }] }),
      ).ok,
    ).toBe(true);
    expect(
      validateCreatePptxArgs(
        baseArgs({ slides: [{ layout: 'kpi', metrics: [{ label: 'A', value: '1', icon: 'rocket' }] }] }),
      ).ok,
    ).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ cover: { image: { attachment_id: 'c' }, extra: 1 } })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ cover: {} })).ok).toBe(false);
    expect(validateCreatePptxArgs(baseArgs({ cover: { image: {} } })).ok).toBe(false);
    expect(
      validateCreatePptxArgs(
        baseArgs({
          cover: { image: { attachment_id: 'cover' } },
          slides: Array.from({ length: 6 }, () => ({
            layout: 'image-full',
            image: { url: 'https://example.com/a.png' },
          })),
        }),
      ).ok,
    ).toBe(false);
  });
});

describe('pptxLayouts: оценщик текста и размеры изображения', () => {
  it('уменьшает кегль для длинного текста и сообщает о переполнении', () => {
    const short = fitFontSize({
      texts: ['Короткий заголовок'],
      box: { w: 10, h: 1.2 },
      candidates: [32, 24, 18, 14],
    });
    expect(short).toMatchObject({ fontSize: 32, fits: true });

    const long = fitFontSize({
      texts: ['Очень длинный текст '.repeat(60)],
      box: { w: 4, h: 0.6 },
      candidates: [28, 20, 12],
    });
    expect(long.fontSize).toBe(12);
    expect(long.fits).toBe(false);
  });

  it('читает размеры PNG из data URI', () => {
    expect(readDataUriDimensions(PNG_DATA_URI)).toEqual({ w: 1, h: 1 });
    expect(readDataUriDimensions('data:image/png;base64,@@@')).toBeNull();
  });
});

describe('create_pptx v3: реальный рендер', () => {
  it('рендерит мастеров и пресеты kpi/process/comparison/cover/image', async () => {
    const input = {
      title: 'Сорта мандаринов',
      subtitle: 'Обзор 2026',
      filename: 'mandarins-v3.pptx',
      theme: 'dark-tech',
      brand: { primary_color: 'AABBCC', accent_color: '445566' },
      logoDataUri: PNG_DATA_URI,
      coverImageDataUri: PNG_DATA_URI,
      slides: [
        { layout: 'section', heading: 'Раздел 1', notes: 'Заметка раздела' },
        {
          layout: 'kpi',
          heading: 'Ключевые цифры',
          metrics: [
            { label: 'Сортов', value: '5', hint: 'в обзоре', icon: 'chart' },
            { label: 'Цена', value: '100–450 ₽', hint: 'за кг', icon: 'card' },
            { label: 'Сладость', value: '8–15 °Brix', icon: 'star' },
          ],
        },
        {
          layout: 'process',
          heading: 'Как выбрать',
          steps: [
            { title: 'Осмотреть кожуру', text: 'Упругая и ароматная' },
            { title: 'Проверить дату', text: 'Свежая упаковка' },
            { title: 'Выбрать сорт', text: 'Сатины или тангарины' },
          ],
        },
        {
          layout: 'comparison',
          heading: 'Сравнение',
          columns: [
            { heading: 'Сатины', bullets: ['Сладкие', 'Легко чистятся'], icon: 'check' },
            { heading: 'Тангарины', bullets: ['Кисло-сладкие', 'Яркий вкус'], icon: 'scale' },
          ],
        },
        {
          layout: 'table',
          heading: 'Цены',
          table: {
            headers: ['Сорт', 'Цена'],
            rows: [
              ['Уншиу', 120],
              ['Муркотт', 320],
            ],
            caption: 'Цены за кг',
          },
        },
        {
          layout: 'chart',
          heading: 'Продажи',
          chart: {
            type: 'bar',
            title: 'Продажи 2026',
            labels: ['Сен', 'Окт'],
            series: [{ name: 'Уншиу', values: [77, 133] }],
          },
        },
        {
          layout: 'image-right',
          heading: 'Фото',
          bullets: ['Тезис'],
          image: { attachment_id: 'img', caption: 'Мандарины', fit: 'contain' },
          notes: 'Заметка фото',
        },
        { layout: 'quote', heading: 'Цитата', subheading: 'Автор' },
        {
          layout: 'closing',
          heading: 'Вывод',
          bullets: ['Пик продаж — ноябрь', 'Берите Уншиу для масс-маркета'],
        },
      ],
      slideImages: {
        6: PNG_DATA_URI,
      },
    };

    const bytes = await renderPptxWithLib(PptxGenJS as never, input as never);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes.length).toBeLessThanOrEqual(10 * 1024 * 1024);

    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    const slideNames = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    expect(slideNames.length).toBe(10);

    const layoutNames = names.filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n));
    expect(layoutNames.length).toBeGreaterThanOrEqual(5);
    const layoutXml = (
      await Promise.all(layoutNames.map((n) => zip.file(n)!.async('string')))
    ).join('\n');
    expect(layoutXml).toContain('Onitask');
    expect(layoutXml).toContain('<p:ph');
    expect(names.some((n) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(n))).toBe(true);

    const slideXml: string[] = [];
    for (const name of slideNames) slideXml.push((await zip.file(name)?.async('string')) ?? '');
    const allSlides = slideXml.join('\n');
    expect(allSlides).toContain('Сорта мандаринов');
    expect(allSlides).toContain('Ключевые цифры');
    expect(allSlides).toContain('100–450 ₽');
    expect(allSlides).toContain('Осмотреть кожуру');
    expect(allSlides).toContain('Сатины');
    expect(allSlides).toContain('Уншиу');
    expect(allSlides).toContain('Цены за кг');
    expect(allSlides).toContain('Цитата');
    expect(allSlides).toContain('Вывод');
    expect(allSlides).toContain('Пик продаж — ноябрь');
    expect(allSlides).toContain('Берите Уншиу для масс-маркета');
    expect(allSlides).toContain('Сен');
    expect(allSlides).toContain('Окт');
    expect(allSlides).toContain('77');
    expect(allSlides).toContain('133');
    // cover с coverImageDataUri использует sizing:'cover' -> должен быть srcRect
    expect(slideXml[0]).toContain('srcRect');
    expect(allSlides).toContain('<a:tbl>');

    const notesNames = names.filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n));
    const notesXml = (
      await Promise.all(notesNames.map((n) => zip.file(n)!.async('string')))
    ).join('\n');
    expect(notesXml).toContain('Заметка раздела');
    expect(notesXml).toContain('Заметка фото');

    // bar-графики рисуются нативными фигурами (видны в любом просмотрщике), без chart XML
    const chartNames = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n));
    expect(chartNames.length).toBe(0);
    const mediaNames = names.filter((n) => /^ppt\/media\//.test(n));
    expect(mediaNames.length).toBeGreaterThanOrEqual(3); // cover + slide image + иконки
  });
});

describe('create_pptx v3: cover.image в инструменте', () => {
  it('резолвит cover.image и передаёт coverImageDataUri в рендер', async () => {
    const { ctx, rows, files, uploads } = makeCtx();
    rows['cover-1'] = {
      id: 'cover-1',
      mime_type: 'image/png',
      size_bytes: PNG_BYTES.length,
      storage_path: 'ws-1/task-1/cover.png',
    };
    files['ws-1/task-1/cover.png'] = PNG_BYTES;
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]));
    const tool = createPptxTool({ render });
    const res = await tool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      cover: { image: { attachment_id: 'cover-1' } },
      slides: [{ heading: 'H', bullets: ['B'] }],
    });
    expect(res.ok).toBe(true);
    expect(uploads).toHaveLength(1);
    const input = (render.mock.calls[0] as unknown[])[0] as { coverImageDataUri?: string };
    expect(input.coverImageDataUri).toBe(PNG_DATA_URI);
  });

  it('возвращает image_failed, если обложечная картинка не найдена', async () => {
    const { ctx } = makeCtx();
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    const tool = createPptxTool({ render });
    const res = await tool.execute!(ctx as never, {
      title: 'T',
      filename: 't.pptx',
      cover: { image: { attachment_id: 'missing' } },
      slides: [{ heading: 'H', bullets: ['B'] }],
    });
    expect(res).toMatchObject({ ok: false, error: 'image_failed' });
    expect(render).not.toHaveBeenCalled();
  });
});

describe('create_pptx v3: placeholder не перезаписывает стиль слайда', () => {
  it('на светлой теме заголовок обложки с картинкой остаётся белым', async () => {
    const bytes = await renderPptxWithLib(PptxGenJS as never, {
      title: 'SOTRANS',
      subtitle: 'Транспортная компания',
      filename: 'sotrans.pptx',
      theme: 'light-corporate',
      coverImageDataUri: PNG_DATA_URI,
      slides: [{ heading: 'О компании', bullets: ['Факт 1'] }],
    } as never);
    const zip = await JSZip.loadAsync(bytes);
    const slide1 = await zip.file('ppt/slides/slide1.xml')!.async('string');
    expect(slide1).toContain('SOTRANS');
    expect(slide1).toContain('FFFFFF');
  });
});
