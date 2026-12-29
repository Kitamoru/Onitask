// ONIT-64: create_docx — схема, валидация, загрузка и реальная генерация docx.
import { describe, it, expect, vi } from 'vitest';
import * as docxLib from 'docx';
import JSZip from 'jszip';
import {
  CREATE_DOCX_PARAMETERS,
  createDocxTool,
  validateCreateDocxArgs,
} from '../../supabase/functions/agent-runtime/docTools';
import { renderDocxWithLib } from '../../supabase/functions/agent-runtime/docxBuilder';

const validArgs = () => ({
  title: 'Квартальный отчёт',
  filename: 'report.docx',
  sections: [
    { heading: 'Итоги', paragraphs: ['Выручка выросла.'], bullets: ['План выполнен', 'Риски учтены'] },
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
    },
    uploads,
    inserts,
  };
}

describe('create_docx: схема и валидация', () => {
  it('схема строгая: additionalProperties false на корне и секциях', () => {
    expect(CREATE_DOCX_PARAMETERS.additionalProperties).toBe(false);
    expect(CREATE_DOCX_PARAMETERS.properties.sections.items.additionalProperties).toBe(false);
    expect(CREATE_DOCX_PARAMETERS.required).toEqual(['title', 'filename', 'sections']);
  });

  it('валидный вход нормализуется', () => {
    const res = validateCreateDocxArgs(validArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.title).toBe('Квартальный отчёт');
    expect(res.value.filename).toBe('report.docx');
    expect(res.value.sections[0].bullets).toEqual(['План выполнен', 'Риски учтены']);
  });

  it('отклоняет лишние ключи, неверное расширение/путь, пустые секции и лимиты', () => {
    expect(validateCreateDocxArgs({ ...validArgs(), extra: 1 }).ok).toBe(false);
    expect(validateCreateDocxArgs({ ...validArgs(), filename: 'report.txt' }).ok).toBe(false);
    expect(validateCreateDocxArgs({ ...validArgs(), filename: '../report.docx' }).ok).toBe(false);
    expect(
      validateCreateDocxArgs({ ...validArgs(), sections: [{ bad: 'x' }] }).ok,
    ).toBe(false);
    expect(
      validateCreateDocxArgs({ ...validArgs(), sections: [{ paragraphs: [''] }] }).ok,
    ).toBe(false);
    expect(
      validateCreateDocxArgs({
        ...validArgs(),
        sections: Array.from({ length: 31 }, () => ({ bullets: ['x'] })),
      }).ok,
    ).toBe(false);
    expect(
      validateCreateDocxArgs({ ...validArgs(), sections: [{ bullets: ['x'.repeat(1001)] }] }).ok,
    ).toBe(false);
  });
});

describe('create_docx: инструмент', () => {
  it('возвращает attachment_id (не storage_path) и загружает байты через uploadGeneratedArtifact', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
    const tool = createDocxTool({ render });

    const res = await tool.execute!(ctx as never, validArgs());

    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-docx-1');
    expect(res.filename).toBe('report.docx');
    expect(render).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.docx$/);
    expect(inserts[0]).toMatchObject({
      filename: 'report.docx',
      execution_id: 'exec-1',
      uploaded_by: 'worker-1',
      source: 'hosted_runtime',
    });
    expect(JSON.stringify(res)).not.toContain('storage_path');
    expect(JSON.stringify(res)).not.toContain('ws-1/task-1');
  });

  it('невалидные аргументы и битые байты возвращаются как tool error', async () => {
    const { ctx } = makeCtx();
    const invalid = createDocxTool({ render: async () => new Uint8Array([0x50, 0x4b]) });
    const badArgs = await invalid.execute!(ctx as never, { ...validArgs(), filename: 'a.pdf' });
    expect(badArgs).toMatchObject({ ok: false, error: 'invalid_arguments' });

    const badMagic = createDocxTool({ render: async () => new Uint8Array([1, 2, 3]) });
    const badBytes = await badMagic.execute!(ctx as never, validArgs());
    expect(badBytes).toMatchObject({ ok: false, error: 'invalid_docx_bytes' });

    const tooBig = new Uint8Array(10 * 1024 * 1024 + 1);
    tooBig[0] = 0x50;
    tooBig[1] = 0x4b;
    const bigTool = createDocxTool({ render: async () => tooBig });
    const big = await bigTool.execute!(ctx as never, validArgs());
    expect(big).toMatchObject({ ok: false, error: 'file_too_large' });
  });

  it('реальная генерация docx: PK-сигнатура, валидный zip и кириллица в документе', async () => {
    const { ctx, uploads } = makeCtx();
    const tool = createDocxTool({ render: (input) => renderDocxWithLib(docxLib as never, input) });

    const res = await tool.execute!(ctx as never, validArgs());
    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-docx-1');
    expect(uploads).toHaveLength(1);

    const bytes = await renderDocxWithLib(docxLib as never, {
      title: 'Квартальный отчёт',
      filename: 'report.docx',
      sections: validArgs().sections,
    });
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024);

    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    const documentXml = await zip.file('word/document.xml')?.async('string');
    expect(documentXml).toContain('Квартальный отчёт');
    expect(documentXml).toContain('Итоги');
    expect(documentXml).toContain('Выручка выросла.');
    expect(documentXml).toContain('План выполнен');
  });
});
