// ONIT-66: create_pdf — схема, валидация, загрузка, реальный PDF с кириллицей
// и fallback на печатный HTML.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import * as fontkitModule from '@pdf-lib/fontkit';
import {
  CREATE_PDF_PARAMETERS,
  createPdfTool,
  validateCreatePdfArgs,
} from '../../supabase/functions/agent-runtime/pdfTools';
import {
  PdfRendererUnavailableError,
  renderPdfWithLib,
  renderPrintableHtml,
} from '../../supabase/functions/agent-runtime/pdfBuilder';

const fontBytes = new Uint8Array(
  readFileSync(join(process.cwd(), 'public', 'fonts', 'dejavu-sans.ttf')),
);
const fontkit = ((fontkitModule as unknown as { default?: unknown }).default ??
  fontkitModule) as unknown;

const validArgs = () => ({
  title: 'Квартальный отчёт',
  filename: 'report.pdf',
  sections: [
    { heading: 'Итоги', paragraphs: ['Выручка выросла на 15%.'], bullets: ['План выполнен', 'Риски учтены'] },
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
            single: async () => ({ data: { id: 'att-pdf-1' }, error: null }),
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

describe('create_pdf: схема и валидация', () => {
  it('схема строгая: additionalProperties false и обязательные поля', () => {
    expect(CREATE_PDF_PARAMETERS.additionalProperties).toBe(false);
    expect(CREATE_PDF_PARAMETERS.properties.sections.items.additionalProperties).toBe(false);
    expect(CREATE_PDF_PARAMETERS.required).toEqual(['title', 'filename', 'sections']);
  });

  it('валидный вход нормализуется', () => {
    const res = validateCreatePdfArgs(validArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.title).toBe('Квартальный отчёт');
    expect(res.value.filename).toBe('report.pdf');
    expect(res.value.sections[0].bullets).toEqual(['План выполнен', 'Риски учтены']);
  });

  it('отклоняет лишние ключи, неверное расширение/путь, пустые секции и лимиты', () => {
    expect(validateCreatePdfArgs({ ...validArgs(), extra: 1 }).ok).toBe(false);
    expect(validateCreatePdfArgs({ ...validArgs(), filename: 'report.docx' }).ok).toBe(false);
    expect(validateCreatePdfArgs({ ...validArgs(), filename: '../report.pdf' }).ok).toBe(false);
    expect(validateCreatePdfArgs({ ...validArgs(), sections: [{ bad: 'x' }] }).ok).toBe(false);
    expect(validateCreatePdfArgs({ ...validArgs(), sections: [{ paragraphs: [''] }] }).ok).toBe(false);
    expect(
      validateCreatePdfArgs({
        ...validArgs(),
        sections: Array.from({ length: 31 }, () => ({ bullets: ['x'] })),
      }).ok,
    ).toBe(false);
    expect(
      validateCreatePdfArgs({ ...validArgs(), sections: [{ bullets: ['x'.repeat(1001)] }] }).ok,
    ).toBe(false);
  });
});

describe('create_pdf: инструмент и рендер', () => {
  it('возвращает attachment_id (не storage_path) и загружает байты через uploadGeneratedArtifact', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const render = vi.fn(async () => new TextEncoder().encode('%PDF-1.7 fake'));
    const tool = createPdfTool({ render });

    const res = await tool.execute!(ctx as never, validArgs());

    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-pdf-1');
    expect(res.filename).toBe('report.pdf');
    expect(res.format).toBe('pdf');
    expect(render).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.pdf$/);
    expect(inserts[0]).toMatchObject({
      filename: 'report.pdf',
      execution_id: 'exec-1',
      uploaded_by: 'worker-1',
      source: 'hosted_runtime',
    });
    expect(JSON.stringify(res)).not.toContain('storage_path');
    expect(JSON.stringify(res)).not.toContain('ws-1/task-1');
  });

  it('невалидные аргументы и битые байты возвращаются как tool error', async () => {
    const { ctx } = makeCtx();
    const invalid = createPdfTool({ render: async () => new TextEncoder().encode('%PDF-') });
    const badArgs = await invalid.execute!(ctx as never, { ...validArgs(), filename: 'a.docx' });
    expect(badArgs).toMatchObject({ ok: false, error: 'invalid_arguments' });

    const badMagic = createPdfTool({ render: async () => new TextEncoder().encode('not a pdf') });
    const badBytes = await badMagic.execute!(ctx as never, validArgs());
    expect(badBytes).toMatchObject({ ok: false, error: 'invalid_pdf_bytes' });
  });

  it('реальный PDF: %PDF-, шрифт с кириллицей встроен, документ валидный', async () => {
    const { ctx } = makeCtx();
    const tool = createPdfTool({
      render: (input) => renderPdfWithLib({ PDFDocument, rgb }, fontkit, fontBytes, input),
    });

    const res = await tool.execute!(ctx as never, validArgs());
    expect(res.ok).toBe(true);
    expect(res.format).toBe('pdf');

    const bytes = await renderPdfWithLib({ PDFDocument, rgb }, fontkit, fontBytes, {
      filename: 'report.pdf',
      title: 'Квартальный отчёт',
      sections: validArgs().sections,
    });
    expect(Buffer.from(bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
    expect(bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024);

    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBeGreaterThanOrEqual(1);
    const raw = Buffer.from(bytes).toString('latin1');
    expect(raw).toContain('DejaVuSans');
    expect(raw).toContain('/ToUnicode');

    // Символы вне шрифта (emoji) не должны ронять рендер.
    const withEmoji = await renderPdfWithLib({ PDFDocument, rgb }, fontkit, fontBytes, {
      filename: 'emoji.pdf',
      title: 'Отчёт 😀',
      sections: [{ paragraphs: ['Строка с эмодзи 🚀 и кириллицей'] }],
    });
    expect(Buffer.from(withEmoji.slice(0, 5)).toString('latin1')).toBe('%PDF-');

    // Длинный текст разбивается на несколько страниц.
    const long = await renderPdfWithLib({ PDFDocument, rgb }, fontkit, fontBytes, {
      filename: 'long.pdf',
      title: 'Длинный документ',
      sections: [{
        heading: 'Раздел',
        paragraphs: Array.from({ length: 20 }, () => 'Длинный абзац текста. '.repeat(10)),
      }],
    });
    const longParsed = await PDFDocument.load(long);
    expect(longParsed.getPageCount()).toBeGreaterThan(1);
  });

  it('если PDF-рендерер недоступен, возвращается печатный HTML с экранированием', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const tool = createPdfTool({
      render: async () => {
        throw new PdfRendererUnavailableError('шрифт недоступен');
      },
    });

    const res = await tool.execute!(ctx as never, {
      ...validArgs(),
      sections: [{ heading: '<script>alert(1)</script>', paragraphs: ['Текст & "кавычки"'] }],
    });

    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-pdf-1');
    expect(res.filename).toBe('report.html');
    expect(res.format).toBe('html');
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.html$/);
    expect(inserts[0]).toMatchObject({
      filename: 'report.html',
      mime_type: 'text/html',
      source: 'hosted_runtime',
    });

    const html = Buffer.from(renderPrintableHtml(validArgs())).toString('utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('@media print');
    const escaped = Buffer.from(
      renderPrintableHtml({
        title: '<b>Т</b>',
        filename: 'x.pdf',
        sections: [{ paragraphs: ['a < b & c'] }],
      }),
    ).toString('utf8');
    expect(escaped).toContain('&lt;b&gt;Т&lt;/b&gt;');
    expect(escaped).toContain('a &lt; b &amp; c');
    expect(escaped).not.toContain('<b>Т</b>');
  });
});
