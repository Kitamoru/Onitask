// ONIT-67: create_pptx — схема, валидация, загрузка и реальная генерация pptx.
import { describe, it, expect, vi } from 'vitest';
import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';
import {
  CREATE_PPTX_PARAMETERS,
  createPptxTool,
  validateCreatePptxArgs,
} from '../../supabase/functions/agent-runtime/pptxTools';
import { renderPptxWithLib } from '../../supabase/functions/agent-runtime/pptxBuilder';

const validArgs = () => ({
  title: 'Квартальная презентация',
  filename: 'slides.pptx',
  slides: [
    { heading: 'Проблема', bullets: ['Мало данных', 'Сроки поджимают'] },
    { heading: 'Решение', bullets: ['Автоматизация'] },
  ],
});

function makeCtx() {
  const uploads: string[] = [];
  const inserts: Record<string, unknown>[] = [];
  const client = {
    storage: {
      from: () => ({
        upload: async (path: string) => {
          uploads.push(path);
          return { error: null };
        },
        remove: async () => ({ error: null }),
      }),
    },
    from: () => ({
      select: () => {
        const chain: Record<string, unknown> = {};
        chain.eq = () => chain;
        chain.maybeSingle = async () => ({ data: null, error: null });
        return chain;
      },
      insert: (row: Record<string, unknown>) => {
        inserts.push(row);
        return {
          select: () => ({
            single: async () => ({ data: { id: 'att-pptx-1' }, error: null }),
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
    },
    uploads,
    inserts,
  };
}

describe('create_pptx: схема и валидация', () => {
  it('схема строгая: additionalProperties false и обязательные поля', () => {
    expect(CREATE_PPTX_PARAMETERS.additionalProperties).toBe(false);
    expect(CREATE_PPTX_PARAMETERS.properties.slides.items.additionalProperties).toBe(false);
    expect(CREATE_PPTX_PARAMETERS.required).toEqual(['title', 'filename', 'slides']);
  });

  it('валидный вход нормализуется', () => {
    const res = validateCreatePptxArgs(validArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.title).toBe('Квартальная презентация');
    expect(res.value.filename).toBe('slides.pptx');
    expect(res.value.slides[0].bullets).toEqual(['Мало данных', 'Сроки поджимают']);
  });

  it('отклоняет лишние ключи, неверное расширение/путь, пустые слайды и лимиты', () => {
    expect(validateCreatePptxArgs({ ...validArgs(), extra: 1 }).ok).toBe(false);
    expect(validateCreatePptxArgs({ ...validArgs(), filename: 'slides.pdf' }).ok).toBe(false);
    expect(validateCreatePptxArgs({ ...validArgs(), filename: '../slides.pptx' }).ok).toBe(false);
    expect(validateCreatePptxArgs({ ...validArgs(), slides: [] }).ok).toBe(false);
    expect(validateCreatePptxArgs({ ...validArgs(), slides: [{}] }).ok).toBe(false);
    expect(validateCreatePptxArgs({ ...validArgs(), slides: [{ bad: 'x' }] }).ok).toBe(false);
    expect(
      validateCreatePptxArgs({ ...validArgs(), slides: Array.from({ length: 31 }, () => ({ heading: 'x' })) }).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs({ ...validArgs(), slides: [{ bullets: ['x'.repeat(501)] }] }).ok,
    ).toBe(false);
    expect(
      validateCreatePptxArgs({
        ...validArgs(),
        slides: [{ bullets: Array.from({ length: 21 }, () => 'x') }],
      }).ok,
    ).toBe(false);
  });
});

describe('create_pptx: инструмент', () => {
  it('возвращает attachment_id (не storage_path) и загружает байты через uploadGeneratedArtifact', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
    const tool = createPptxTool({ render });

    const res = await tool.execute!(ctx as never, validArgs());

    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-pptx-1');
    expect(res.filename).toBe('slides.pptx');
    expect(render).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.pptx$/);
    expect(inserts[0]).toMatchObject({
      filename: 'slides.pptx',
      execution_id: 'exec-1',
      uploaded_by: 'worker-1',
      source: 'hosted_runtime',
    });
    expect(JSON.stringify(res)).not.toContain('storage_path');
    expect(JSON.stringify(res)).not.toContain('ws-1/task-1');
  });

  it('невалидные аргументы и битые байты возвращаются как tool error', async () => {
    const { ctx } = makeCtx();
    const invalid = createPptxTool({ render: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]) });
    const badArgs = await invalid.execute!(ctx as never, { ...validArgs(), filename: 'a.pdf' });
    expect(badArgs).toMatchObject({ ok: false, error: 'invalid_arguments' });

    const badMagic = createPptxTool({ render: async () => new Uint8Array([1, 2, 3, 4]) });
    const badBytes = await badMagic.execute!(ctx as never, validArgs());
    expect(badBytes).toMatchObject({ ok: false, error: 'invalid_pptx_bytes' });

    const tooBig = new Uint8Array(10 * 1024 * 1024 + 1);
    tooBig[0] = 0x50;
    tooBig[1] = 0x4b;
    tooBig[2] = 0x03;
    tooBig[3] = 0x04;
    const bigTool = createPptxTool({ render: async () => tooBig });
    const big = await bigTool.execute!(ctx as never, validArgs());
    expect(big).toMatchObject({ ok: false, error: 'file_too_large' });
  });

  it('реальная генерация pptx: PK-сигнатура, валидный zip, слайды и кириллица', async () => {
    const { ctx, uploads } = makeCtx();
    const tool = createPptxTool({ render: (input) => renderPptxWithLib(PptxGenJS as never, input) });

    const res = await tool.execute!(ctx as never, validArgs());
    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-pptx-1');
    expect(uploads).toHaveLength(1);

    const bytes = await renderPptxWithLib(PptxGenJS as never, {
      filename: 'slides.pptx',
      title: 'Квартальная презентация',
      slides: validArgs().slides,
    });
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024);

    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slideFiles.length).toBe(3); // титульный + два контентных
    const slide1 = await zip.file('ppt/slides/slide1.xml')?.async('string');
    const slide2 = await zip.file('ppt/slides/slide2.xml')?.async('string');
    expect(slide1).toContain('Квартальная презентация');
    expect(slide2).toContain('Проблема');
    expect(slide2).toContain('Мало данных');
    expect(slide2).toContain('Сроки поджимают');
  });
});
