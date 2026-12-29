// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/xlsxTools.ts
//
// ONIT-65: инструмент create_xlsx для цикла hosted-агента.
// Чистый модуль без esm.sh: JSON-схема, строгая валидация входа и фабрика с
// инъекцией рендерера. Возвращает только attachment_id (не путь в бакете);
// байты проходят проверку размера/сигнатуры PK и загружаются через
// uploadGeneratedArtifact (дедуп по имени в execution_id).

import {
  MAX_FILENAME_LENGTH,
  extensionOf,
  sanitizeFilename,
} from './attachments.ts';
import { MAX_ARTIFACT_BYTES, uploadGeneratedArtifact } from './persistAttachments.ts';
import type { ToolDefinition, ToolExecutionResult } from './toolRegistry.ts';
import type { CreateXlsxInput, CreateXlsxSheet, XlsxCell } from './xlsxBuilder.ts';

export const CREATE_XLSX_TOOL_NAME = 'create_xlsx';
export const MAX_XLSX_SHEETS = 10;
export const MAX_XLSX_SHEET_NAME = 31;
export const MAX_XLSX_HEADERS = 50;
export const MAX_XLSX_HEADER_LENGTH = 200;
export const MAX_XLSX_ROWS_PER_SHEET = 1000;
export const MAX_XLSX_CELLS_PER_ROW = 50;
export const MAX_XLSX_TOTAL_CELLS = 5000;
export const MAX_XLSX_CELL_LENGTH = 300;
export const MAX_XLSX_TOTAL_TEXT = 50_000;

const INVALID_SHEET_NAME = /[\\/?*\[\]:]/;

const CELL_SCHEMA = {
  anyOf: [
    { type: 'string', maxLength: MAX_XLSX_CELL_LENGTH },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'null' },
  ],
};

const SHEET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'rows'],
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_XLSX_SHEET_NAME,
      description: 'Имя листа (до 31 символа, без []:*?/\\)',
    },
    headers: {
      type: 'array',
      maxItems: MAX_XLSX_HEADERS,
      items: { type: 'string', minLength: 1, maxLength: MAX_XLSX_HEADER_LENGTH },
      description: 'Необязательные заголовки колонок (первая строка, жирная)',
    },
    rows: {
      type: 'array',
      maxItems: MAX_XLSX_ROWS_PER_SHEET,
      items: {
        type: 'array',
        maxItems: MAX_XLSX_CELLS_PER_ROW,
        items: CELL_SCHEMA,
      },
      description:
        'Строки данных: ячейки — строка (короткое значение, до 300 символов), число, boolean или null; не вставляй абзацы и длинные цитаты',
    },
  },
};

export const CREATE_XLSX_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['filename', 'sheets'],
  properties: {
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FILENAME_LENGTH,
      description: 'Имя файла с расширением .xlsx (без пути)',
    },
    sheets: {
      type: 'array',
      maxItems: MAX_XLSX_SHEETS,
      items: SHEET_SCHEMA,
      description: 'Листы книги: { name, headers?, rows }',
    },
  },
};

export const CREATE_XLSX_DESCRIPTION =
  'Создать книгу .xlsx на сервере и вернуть attachment_id. ' +
  'Вход: filename (обязательно .xlsx), sheets[] ({ name, headers?: string[], rows: (string|number|boolean|null)[][] }). ' +
  'После успеха передай attachment_id в submit_result.attachment_ids — путь в бакете модели не возвращается. ' +
  'Пиши компактно: для обзоров/подборок обычно 5–20 строк и короткие ячейки (до 150 символов), подробности — в тексте результата. ' +
  'Лимиты: до 10 листов, 1000 строк и 50 колонок на лист, 5000 ячеек и 50 000 символов суммарно, файл до 10 МБ.';

export interface CreateXlsxIssue {
  path: string;
  message: string;
}

export type CreateXlsxValidation =
  | { ok: true; value: CreateXlsxInput }
  | { ok: false; issues: CreateXlsxIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function validateCreateXlsxArgs(raw: unknown): CreateXlsxValidation {
  const issues: CreateXlsxIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент create_xlsx должен быть объектом.' }] };
  }
  const allowedRoot = new Set(['filename', 'sheets']);
  for (const key of Object.keys(raw)) {
    if (!allowedRoot.has(key)) add(`$.${key}`, 'Лишний ключ — схема create_xlsx его не допускает.');
  }

  const filenameRaw = asTrimmed(raw.filename);
  let filenameOk = false;
  if (!filenameRaw) {
    add('$.filename', 'filename обязателен.');
  } else if (filenameRaw.length > MAX_FILENAME_LENGTH) {
    add('$.filename', `filename длиннее ${MAX_FILENAME_LENGTH} символов.`);
  } else if (sanitizeFilename(filenameRaw) !== filenameRaw) {
    add('$.filename', 'filename не должен содержать путь.');
  } else if (extensionOf(filenameRaw) !== 'xlsx') {
    add('$.filename', 'filename должен оканчиваться на .xlsx.');
  } else {
    filenameOk = true;
  }

  const sheets: CreateXlsxSheet[] = [];
  let totalCells = 0;
  let totalText = 0;

  if (!Array.isArray(raw.sheets)) {
    add('$.sheets', 'sheets должен быть массивом.');
  } else {
    if (raw.sheets.length === 0) add('$.sheets', 'Нужен хотя бы один лист.');
    if (raw.sheets.length > MAX_XLSX_SHEETS) {
      add('$.sheets', `Не больше ${MAX_XLSX_SHEETS} листов.`);
    }
    const seenNames = new Set<string>();
    raw.sheets.forEach((item, index) => {
      const base = `$.sheets[${index}]`;
      if (!isPlainObject(item)) {
        add(base, 'Лист должен быть объектом.');
        return;
      }
      for (const key of Object.keys(item)) {
        if (!['name', 'headers', 'rows'].includes(key)) {
          add(`${base}.${key}`, 'Лишний ключ листа.');
        }
      }

      const nameRaw = asTrimmed(item.name);
      let nameOk = false;
      if (!nameRaw) {
        add(`${base}.name`, 'name обязателен.');
      } else if (nameRaw.length > MAX_XLSX_SHEET_NAME) {
        add(`${base}.name`, `name длиннее ${MAX_XLSX_SHEET_NAME} символов.`);
      } else if (INVALID_SHEET_NAME.test(nameRaw)) {
        add(`${base}.name`, 'name содержит недопустимые символы: []:*?/\\');
      } else if (nameRaw.startsWith("'") || nameRaw.endsWith("'")) {
        add(`${base}.name`, "name не может начинаться или заканчиваться апострофом.");
      } else if (seenNames.has(nameRaw.toLowerCase())) {
        add(`${base}.name`, 'Имя листа уже использовано.');
      } else {
        seenNames.add(nameRaw.toLowerCase());
        nameOk = true;
      }

      let headers: string[] | undefined;
      let hasContent = false;
      if (item.headers !== undefined) {
        if (!Array.isArray(item.headers)) {
          add(`${base}.headers`, 'headers должен быть массивом строк.');
        } else if (item.headers.length === 0) {
          add(`${base}.headers`, 'headers не может быть пустым массивом.');
        } else {
          if (item.headers.length > MAX_XLSX_HEADERS) {
            add(`${base}.headers`, `Не больше ${MAX_XLSX_HEADERS} заголовков.`);
          }
          const parsedHeaders: string[] = [];
          item.headers.forEach((entry, i) => {
            const text = asTrimmed(entry);
            if (!text) {
              add(`${base}.headers[${i}]`, 'Заголовок не может быть пустым.');
            } else if (text.length > MAX_XLSX_HEADER_LENGTH) {
              add(`${base}.headers[${i}]`, `Заголовок длиннее ${MAX_XLSX_HEADER_LENGTH} символов.`);
            } else {
              parsedHeaders.push(text);
              totalText += text.length;
              totalCells += 1;
              hasContent = true;
            }
          });
          if (parsedHeaders.length > 0) headers = parsedHeaders;
        }
      }

      const rows: XlsxCell[][] = [];
      if (!Array.isArray(item.rows)) {
        add(`${base}.rows`, 'rows должен быть массивом строк.');
      } else {
        if (item.rows.length > MAX_XLSX_ROWS_PER_SHEET) {
          add(`${base}.rows`, `Не больше ${MAX_XLSX_ROWS_PER_SHEET} строк на лист.`);
        }
        item.rows.forEach((row, r) => {
          const rowBase = `${base}.rows[${r}]`;
          if (!Array.isArray(row)) {
            add(rowBase, 'Строка должна быть массивом ячеек.');
            return;
          }
          if (row.length === 0) {
            add(rowBase, 'Строка не может быть пустой.');
            return;
          }
          if (row.length > MAX_XLSX_CELLS_PER_ROW) {
            add(rowBase, `Не больше ${MAX_XLSX_CELLS_PER_ROW} ячеек в строке.`);
          }
          const parsedRow: XlsxCell[] = [];
          row.forEach((cell, c) => {
            const cellPath = `${rowBase}[${c}]`;
            if (cell === null) {
              parsedRow.push(null);
              totalCells += 1;
              return;
            }
            if (typeof cell === 'string') {
              if (cell.length > MAX_XLSX_CELL_LENGTH) {
                add(cellPath, `Ячейка длиннее ${MAX_XLSX_CELL_LENGTH} символов.`);
              } else {
                parsedRow.push(cell);
                totalText += cell.length;
                totalCells += 1;
              }
              return;
            }
            if (typeof cell === 'number') {
              if (!Number.isFinite(cell)) {
                add(cellPath, 'Число должно быть конечным.');
              } else {
                parsedRow.push(cell);
                totalCells += 1;
              }
              return;
            }
            if (typeof cell === 'boolean') {
              parsedRow.push(cell);
              totalCells += 1;
              return;
            }
            add(cellPath, 'Ячейка должна быть строкой, числом, boolean или null.');
          });
          if (parsedRow.length > 0) {
            rows.push(parsedRow);
            hasContent = true;
          }
        });
      }

      if (!hasContent) add(base, 'Лист должен содержать headers или rows.');
      if (nameOk) {
        const sheet: CreateXlsxSheet = { name: nameRaw!, rows };
        if (headers) sheet.headers = headers;
        sheets.push(sheet);
      }
    });
  }

  if (totalCells > MAX_XLSX_TOTAL_CELLS) {
    add('$.sheets', `Суммарно не больше ${MAX_XLSX_TOTAL_CELLS} ячеек.`);
  }
  if (totalText > MAX_XLSX_TOTAL_TEXT) {
    add('$.sheets', `Суммарный текст книги длиннее ${MAX_XLSX_TOTAL_TEXT} символов.`);
  }

  if (issues.length > 0 || !filenameRaw || !filenameOk) {
    return { ok: false, issues };
  }
  return { ok: true, value: { filename: filenameRaw, sheets } };
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

export interface CreateXlsxToolOptions {
  render: (input: CreateXlsxInput) => Promise<Uint8Array | ArrayBuffer | ArrayLike<number>>;
}

export function createXlsxTool(options: CreateXlsxToolOptions): ToolDefinition {
  return {
    name: CREATE_XLSX_TOOL_NAME,
    description: CREATE_XLSX_DESCRIPTION,
    parameters: CREATE_XLSX_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateCreateXlsxArgs(args);
      if (!validation.ok) {
        return { ok: false, error: 'invalid_arguments', issues: validation.issues };
      }
      const input = validation.value;
      let bytes: Uint8Array;
      try {
        bytes = toBytes(await options.render(input));
      } catch (err) {
        return {
          ok: false,
          error: 'tool_failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (bytes.length === 0) {
        return { ok: false, error: 'empty_document', message: 'Книга пустая.' };
      }
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return {
          ok: false,
          error: 'file_too_large',
          message: `Книга больше 10 МБ (${bytes.length} байт).`,
        };
      }
      if (!(bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) {
        return {
          ok: false,
          error: 'invalid_xlsx_bytes',
          message: 'Сгенерированные байты не являются xlsx (нет сигнатуры PK).',
        };
      }
      const uploaded = await uploadGeneratedArtifact(ctx.supabase, {
        workspaceId: ctx.workspaceId,
        taskId: ctx.taskId,
        executionId: ctx.executionId,
        filename: input.filename,
        bytes,
        uploadedBy: ctx.uploadedBy ?? null,
      });
      if (!uploaded.ok || !uploaded.attachment) {
        return {
          ok: false,
          error: 'upload_failed',
          message: uploaded.error ?? 'Не удалось сохранить книгу.',
        };
      }
      return {
        ok: true,
        attachment_id: uploaded.attachment.id,
        filename: uploaded.attachment.filename,
      };
    },
  };
}
