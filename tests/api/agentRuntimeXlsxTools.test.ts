// ONIT-65: create_xlsx — схема, валидация, загрузка и реальная генерация xlsx.
import { describe, it, expect, vi } from 'vitest';
import ExcelJS from 'exceljs';
import {
  CREATE_XLSX_PARAMETERS,
  createXlsxTool,
  validateCreateXlsxArgs,
} from '../../supabase/functions/agent-runtime/xlsxTools';
import { renderXlsxWithLib } from '../../supabase/functions/agent-runtime/xlsxBuilder';

const validArgs = () => ({
  filename: 'report.xlsx',
  sheets: [
    {
      name: 'План',
      headers: ['Задача', 'Срок', 'Статус'],
      rows: [
        ['ONIT-65', '2026-12-30', 'в работе'],
        ['Проверка', null, true],
        ['Число', 42.5, false],
      ],
    },
    { name: 'Итоги', rows: [['Готово', 3]] },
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
            single: async () => ({ data: { id: 'att-xlsx-1' }, error: null }),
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

describe('create_xlsx: схема и валидация', () => {
  it('схема строгая: additionalProperties false и обязательные поля', () => {
    expect(CREATE_XLSX_PARAMETERS.additionalProperties).toBe(false);
    expect(CREATE_XLSX_PARAMETERS.properties.sheets.items.additionalProperties).toBe(false);
    expect(CREATE_XLSX_PARAMETERS.required).toEqual(['filename', 'sheets']);
  });

  it('валидный вход нормализуется', () => {
    const res = validateCreateXlsxArgs(validArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.filename).toBe('report.xlsx');
    expect(res.value.sheets).toHaveLength(2);
    expect(res.value.sheets[0].headers).toEqual(['Задача', 'Срок', 'Статус']);
    expect(res.value.sheets[0].rows[2][1]).toBe(42.5);
  });

  it('отклоняет лишние ключи, неверное расширение/путь, плохие листы и лимиты', () => {
    expect(validateCreateXlsxArgs({ ...validArgs(), extra: 1 }).ok).toBe(false);
    expect(validateCreateXlsxArgs({ ...validArgs(), filename: 'report.pdf' }).ok).toBe(false);
    expect(validateCreateXlsxArgs({ ...validArgs(), filename: '../report.xlsx' }).ok).toBe(false);
    expect(validateCreateXlsxArgs({ ...validArgs(), sheets: [] }).ok).toBe(false);
    expect(
      validateCreateXlsxArgs({
        ...validArgs(),
        sheets: [{ name: 'План', rows: [['a']] }, { name: 'план', rows: [['b']] }],
      }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({ ...validArgs(), sheets: [{ name: 'a/b', rows: [['x']] }] }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({ ...validArgs(), sheets: [{ name: 'x'.repeat(32), rows: [['x']] }] }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({ ...validArgs(), sheets: [{ name: 'S', rows: [] }] }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({ ...validArgs(), sheets: [{ name: 'S', rows: [{ a: 1 }] }] }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({ ...validArgs(), sheets: [{ name: 'S', rows: [[{ x: 1 }]] }] }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({
        ...validArgs(),
        sheets: [{ name: 'S', rows: Array.from({ length: 1001 }, () => ['x']) }],
      }).ok,
    ).toBe(false);
    expect(
      validateCreateXlsxArgs({
        ...validArgs(),
        sheets: [{ name: 'S', rows: [['x'.repeat(1001)]] }],
      }).ok,
    ).toBe(false);
  });
});

describe('create_xlsx: инструмент', () => {
  it('возвращает attachment_id (не storage_path) и загружает байты через uploadGeneratedArtifact', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const render = vi.fn(async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
    const tool = createXlsxTool({ render });

    const res = await tool.execute!(ctx as never, validArgs());

    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-xlsx-1');
    expect(res.filename).toBe('report.xlsx');
    expect(render).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.xlsx$/);
    expect(inserts[0]).toMatchObject({
      filename: 'report.xlsx',
      execution_id: 'exec-1',
      uploaded_by: 'worker-1',
      source: 'hosted_runtime',
    });
    expect(JSON.stringify(res)).not.toContain('storage_path');
    expect(JSON.stringify(res)).not.toContain('ws-1/task-1');
  });

  it('невалидные аргументы и битые байты возвращаются как tool error', async () => {
    const { ctx } = makeCtx();
    const invalid = createXlsxTool({ render: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]) });
    const badArgs = await invalid.execute!(ctx as never, { ...validArgs(), filename: 'a.pdf' });
    expect(badArgs).toMatchObject({ ok: false, error: 'invalid_arguments' });

    const badMagic = createXlsxTool({ render: async () => new Uint8Array([1, 2, 3, 4]) });
    const badBytes = await badMagic.execute!(ctx as never, validArgs());
    expect(badBytes).toMatchObject({ ok: false, error: 'invalid_xlsx_bytes' });

    const tooBig = new Uint8Array(10 * 1024 * 1024 + 1);
    tooBig[0] = 0x50;
    tooBig[1] = 0x4b;
    tooBig[2] = 0x03;
    tooBig[3] = 0x04;
    const bigTool = createXlsxTool({ render: async () => tooBig });
    const big = await bigTool.execute!(ctx as never, validArgs());
    expect(big).toMatchObject({ ok: false, error: 'file_too_large' });
  });

  it('реальная генерация xlsx: PK-сигнатура, файл читается ExcelJS и содержит кириллицу', async () => {
    const { ctx, uploads } = makeCtx();
    const tool = createXlsxTool({ render: (input) => renderXlsxWithLib(ExcelJS as never, input) });

    const res = await tool.execute!(ctx as never, validArgs());
    expect(res.ok).toBe(true);
    expect(res.attachment_id).toBe('att-xlsx-1');
    expect(uploads).toHaveLength(1);

    const bytes = await renderXlsxWithLib(ExcelJS as never, {
      filename: 'report.xlsx',
      sheets: validArgs().sheets,
    });
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as never);
    const plan = workbook.getWorksheet('План');
    expect(plan).toBeTruthy();
    expect(plan!.getCell('A1').value).toBe('Задача');
    expect(plan!.getCell('B1').value).toBe('Срок');
    expect(plan!.getCell('A2').value).toBe('ONIT-65');
    expect(plan!.getCell('C2').value).toBe('в работе');
    expect(plan!.getCell('C3').value).toBe(true);
    expect(plan!.getCell('B4').value).toBe(42.5);
    const totals = workbook.getWorksheet('Итоги');
    expect(totals).toBeTruthy();
    expect(totals!.getCell('A1').value).toBe('Готово');
    expect(totals!.getCell('B1').value).toBe(3);
  });
});
