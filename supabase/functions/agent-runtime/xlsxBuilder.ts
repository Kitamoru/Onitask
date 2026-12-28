// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/xlsxBuilder.ts
//
// ONIT-65: чистая сборка книги xlsx. Библиотека передаётся снаружи:
//   • Edge: xlsxRenderer.ts импортирует exceljs с esm.sh@4.4.0;
//   • тесты: тот же код вызывается с npm-пакетом exceljs@4.4.0.

export type XlsxCell = string | number | boolean | null;

export interface CreateXlsxSheet {
  name: string;
  headers?: string[];
  rows: XlsxCell[][];
}

export interface CreateXlsxInput {
  filename: string;
  sheets: CreateXlsxSheet[];
}

export interface XlsxLib {
  Workbook: any;
}

export function buildXlsxWorkbook(lib: XlsxLib, input: CreateXlsxInput): any {
  const workbook = new lib.Workbook();
  workbook.creator = 'Onitask';
  workbook.created = new Date();

  for (const sheet of input.sheets) {
    const worksheet = workbook.addWorksheet(sheet.name);
    if (sheet.headers && sheet.headers.length > 0) {
      const headerRow = worksheet.addRow(sheet.headers);
      headerRow.font = { bold: true };
    }
    for (const row of sheet.rows) {
      worksheet.addRow(row);
    }
  }

  return workbook;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

export async function renderXlsxWithLib(
  lib: XlsxLib,
  input: CreateXlsxInput,
): Promise<Uint8Array> {
  const workbook = buildXlsxWorkbook(lib, input);
  const output = await workbook.xlsx.writeBuffer();
  return toBytes(output);
}
