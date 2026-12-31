// src/lib/server/assistant/files.ts
// Сборка файлов ассистента (xlsx/docx/pdf/pptx) — переиспользуем чистые
// builders из agent-runtime и npm-библиотеки. Файлы живут только в памяти
// воркера и отправляются в чат; в доску/БД не пишутся.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import * as docxLib from 'docx';
import * as pdfLibModule from 'pdf-lib';
import * as fontkitModule from '@pdf-lib/fontkit';
import PptxGenJS from 'pptxgenjs';
import {
  renderXlsxWithLib,
  type CreateXlsxInput,
  type CreateXlsxSheet,
  type XlsxCell,
} from '../../../../supabase/functions/agent-runtime/xlsxBuilder';
import {
  renderDocxWithLib,
  type CreateDocxInput,
  type CreateDocxSection,
} from '../../../../supabase/functions/agent-runtime/docxBuilder';
import {
  renderPdfWithLib,
  type CreatePdfInput,
  type CreatePdfSection,
} from '../../../../supabase/functions/agent-runtime/pdfBuilder';
import {
  renderPptxWithLib,
  type CreatePptxInput,
  type CreatePptxSlide,
} from '../../../../supabase/functions/agent-runtime/pptxBuilder';
import type { ProviderToolDef } from './providerTypes';

export const ASSISTANT_FILE_TOOLS = ['create_xlsx', 'create_docx', 'create_pdf', 'create_pptx'] as const;
export type AssistantFileToolName = (typeof ASSISTANT_FILE_TOOLS)[number];

export function isAssistantFileTool(name: string): name is AssistantFileToolName {
  return (ASSISTANT_FILE_TOOLS as readonly string[]).includes(name);
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILENAME_LENGTH = 120;

const MIME_BY_EXT: Record<AssistantFileToolName, string> = {
  create_xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  create_docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  create_pdf: 'application/pdf',
  create_pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

function safeFilename(raw: unknown, ext: string): string | null {
  const value = asTrimmed(raw);
  if (!value) return null;
  let name = value.split(/[\\/]/).pop() || '';
  name = name.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim();
  if (!name || name === '.' || name === '..') name = 'file';
  const suffix = '.' + ext;
  const dot = name.lastIndexOf('.');
  const existingExt = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (existingExt && existingExt !== ext) return null;
  if (name.toLowerCase().endsWith(suffix)) name = name.slice(0, -suffix.length);
  name = name.replace(/[. ]+$/g, '').trim() || 'file';
  const maxBase = MAX_FILENAME_LENGTH - suffix.length;
  if (name.length > maxBase) name = name.slice(0, maxBase).trim() || 'file';
  return name + suffix;
}

function firstIssues(issues: Array<{ path: string; message: string }>): string {
  return issues
    .slice(0, 3)
    .map((issue) => issue.path + ': ' + issue.message)
    .join('; ');
}

function validateSections(
  raw: unknown,
  kind: 'docx' | 'pdf',
): { ok: true; value: CreateDocxInput | CreatePdfInput } | { ok: false; message: string } {
  const issues: Array<{ path: string; message: string }> = [];
  const add = (issuePath: string, message: string) => issues.push({ path: issuePath, message });
  if (!isRecord(raw)) return { ok: false, message: 'Аргументы должны быть объектом.' };
  const allowed = new Set(['title', 'filename', 'sections']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) add('$.' + key, 'Лишний ключ.');
  }
  const title = asTrimmed(raw.title);
  if (!title) add('$.title', 'title обязателен.');
  else if (title.length > 200) add('$.title', 'title длиннее 200 символов.');
  const filename = safeFilename(raw.filename, kind);
  if (!filename) add('$.filename', 'filename обязателен.');
  const sections: Array<CreateDocxSection | CreatePdfSection> = [];
  let totalText = title?.length ?? 0;
  if (!Array.isArray(raw.sections) || raw.sections.length === 0) {
    add('$.sections', 'Нужна хотя бы одна секция.');
  } else if (raw.sections.length > 20) {
    add('$.sections', 'Не больше 20 секций.');
  } else {
    raw.sections.forEach((item, index) => {
      const base = '$.sections[' + index + ']';
      if (!isRecord(item)) {
        add(base, 'Секция должна быть объектом.');
        return;
      }
      for (const key of Object.keys(item)) {
        if (!['heading', 'paragraphs', 'bullets'].includes(key)) add(base + '.' + key, 'Лишний ключ.');
      }
      const section: CreateDocxSection = {};
      if (item.heading !== undefined) {
        const heading = asTrimmed(item.heading);
        if (!heading) add(base + '.heading', 'heading пустой.');
        else if (heading.length > 200) add(base + '.heading', 'heading длиннее 200 символов.');
        else {
          section.heading = heading;
          totalText += heading.length;
        }
      }
      if (item.paragraphs !== undefined) {
        if (!Array.isArray(item.paragraphs)) add(base + '.paragraphs', 'paragraphs должен быть массивом.');
        else if (item.paragraphs.length > 30) add(base + '.paragraphs', 'Не больше 30 абзацев.');
        else {
          const list: string[] = [];
          item.paragraphs.forEach((p, i) => {
            const text = asTrimmed(p);
            if (!text) add(base + '.paragraphs[' + i + ']', 'Пустой абзац.');
            else if (text.length > 3000) add(base + '.paragraphs[' + i + ']', 'Абзац длиннее 3000 символов.');
            else {
              list.push(text);
              totalText += text.length;
            }
          });
          if (list.length) section.paragraphs = list;
        }
      }
      if (item.bullets !== undefined) {
        if (!Array.isArray(item.bullets)) add(base + '.bullets', 'bullets должен быть массивом.');
        else if (item.bullets.length > 30) add(base + '.bullets', 'Не больше 30 пунктов.');
        else {
          const list: string[] = [];
          item.bullets.forEach((b, i) => {
            const text = asTrimmed(b);
            if (!text) add(base + '.bullets[' + i + ']', 'Пустой пункт.');
            else if (text.length > 500) add(base + '.bullets[' + i + ']', 'Пункт длиннее 500 символов.');
            else {
              list.push(text);
              totalText += text.length;
            }
          });
          if (list.length) section.bullets = list;
        }
      }
      sections.push(section);
    });
  }
  if (totalText > 50_000) add('$.sections', 'Слишком много текста (лимит 50000 символов).');
  if (issues.length > 0 || !title || !filename) {
    return { ok: false, message: firstIssues(issues) || 'Некорректные аргументы.' };
  }
  return { ok: true, value: { title, filename, sections } };
}

function validateXlsx(raw: unknown): { ok: true; value: CreateXlsxInput } | { ok: false; message: string } {
  const issues: Array<{ path: string; message: string }> = [];
  const add = (issuePath: string, message: string) => issues.push({ path: issuePath, message });
  if (!isRecord(raw)) return { ok: false, message: 'Аргументы должны быть объектом.' };
  for (const key of Object.keys(raw)) {
    if (!['filename', 'sheets'].includes(key)) add('$.' + key, 'Лишний ключ.');
  }
  const filename = safeFilename(raw.filename, 'xlsx');
  if (!filename) add('$.filename', 'filename обязателен.');
  const sheets: CreateXlsxSheet[] = [];
  let totalCells = 0;
  let totalText = 0;
  if (!Array.isArray(raw.sheets) || raw.sheets.length === 0) {
    add('$.sheets', 'Нужен хотя бы один лист.');
  } else if (raw.sheets.length > 5) {
    add('$.sheets', 'Не больше 5 листов.');
  } else {
    const seenNames = new Set<string>();
    raw.sheets.forEach((item, index) => {
      const base = '$.sheets[' + index + ']';
      if (!isRecord(item)) {
        add(base, 'Лист должен быть объектом.');
        return;
      }
      for (const key of Object.keys(item)) {
        if (!['name', 'headers', 'rows'].includes(key)) add(base + '.' + key, 'Лишний ключ.');
      }
      const rawName = asTrimmed(item.name);
      let name = (rawName || 'Sheet' + (index + 1)).replace(/[\\/?*\[\]:]/g, ' ').trim().slice(0, 31);
      if (!name) name = 'Sheet' + (index + 1);
      let unique = name;
      let suffix = 2;
      while (seenNames.has(unique.toLowerCase())) {
        const tail = ' (' + suffix + ')';
        unique = name.slice(0, 31 - tail.length) + tail;
        suffix += 1;
      }
      seenNames.add(unique.toLowerCase());
      const headers: string[] = [];
      if (item.headers !== undefined) {
        if (!Array.isArray(item.headers)) add(base + '.headers', 'headers должен быть массивом.');
        else if (item.headers.length > 20) add(base + '.headers', 'Не больше 20 колонок.');
        else {
          item.headers.forEach((h, i) => {
            const text = asTrimmed(h);
            if (!text) add(base + '.headers[' + i + ']', 'Пустой заголовок.');
            else if (text.length > 100) add(base + '.headers[' + i + ']', 'Заголовок длиннее 100 символов.');
            else {
              headers.push(text);
              totalText += text.length;
              totalCells += 1;
            }
          });
        }
      }
      const rows: XlsxCell[][] = [];
      if (!Array.isArray(item.rows)) add(base + '.rows', 'rows должен быть массивом.');
      else if (item.rows.length > 500) add(base + '.rows', 'Не больше 500 строк.');
      else {
        item.rows.forEach((row, r) => {
          if (!Array.isArray(row)) {
            add(base + '.rows[' + r + ']', 'Строка должна быть массивом.');
            return;
          }
          if (row.length > 20) add(base + '.rows[' + r + ']', 'Не больше 20 колонок.');
          const cells: XlsxCell[] = [];
          row.slice(0, 20).forEach((cell, c) => {
            if (cell === null || typeof cell === 'number' || typeof cell === 'boolean') {
              cells.push(cell);
              totalCells += 1;
              return;
            }
            if (typeof cell === 'string') {
              const text = cell.trim();
              if (text.length > 300) add(base + '.rows[' + r + '][' + c + ']', 'Ячейка длиннее 300 символов.');
              else {
                // Строка хранится как строка (exceljs shared string), не как формула.
                cells.push(text);
                totalText += text.length;
                totalCells += 1;
              }
              return;
            }
            add(base + '.rows[' + r + '][' + c + ']', 'Недопустимый тип ячейки.');
          });
          rows.push(cells);
        });
      }
      sheets.push({ name: unique, ...(headers.length ? { headers } : {}), rows });
    });
  }
  if (totalCells > 5000) add('$.sheets', 'Слишком много ячеек (лимит 5000).');
  if (totalText > 50_000) add('$.sheets', 'Слишком много текста (лимит 50000 символов).');
  if (issues.length > 0 || !filename) {
    return { ok: false, message: firstIssues(issues) || 'Некорректные аргументы.' };
  }
  return { ok: true, value: { filename, sheets } };
}

function validatePptx(raw: unknown): { ok: true; value: CreatePptxInput } | { ok: false; message: string } {
  const issues: Array<{ path: string; message: string }> = [];
  const add = (issuePath: string, message: string) => issues.push({ path: issuePath, message });
  if (!isRecord(raw)) return { ok: false, message: 'Аргументы должны быть объектом.' };
  for (const key of Object.keys(raw)) {
    if (!['title', 'subtitle', 'filename', 'slides'].includes(key)) add('$.' + key, 'Лишний ключ.');
  }
  const title = asTrimmed(raw.title);
  if (!title) add('$.title', 'title обязателен.');
  else if (title.length > 200) add('$.title', 'title длиннее 200 символов.');
  const subtitle = raw.subtitle === undefined ? undefined : asTrimmed(raw.subtitle) ?? '';
  if (subtitle && subtitle.length > 300) add('$.subtitle', 'subtitle длиннее 300 символов.');
  const filename = safeFilename(raw.filename, 'pptx');
  if (!filename) add('$.filename', 'filename обязателен.');
  const slides: CreatePptxSlide[] = [];
  let totalText = (title?.length ?? 0) + (subtitle?.length ?? 0);
  if (!Array.isArray(raw.slides) || raw.slides.length === 0) {
    add('$.slides', 'Нужен хотя бы один слайд (кроме титульного).');
  } else if (raw.slides.length > 12) {
    add('$.slides', 'Не больше 12 содержательных слайдов.');
  } else {
    raw.slides.forEach((item, index) => {
      const base = '$.slides[' + index + ']';
      if (!isRecord(item)) {
        add(base, 'Слайд должен быть объектом.');
        return;
      }
      for (const key of Object.keys(item)) {
        if (!['heading', 'bullets', 'notes'].includes(key)) add(base + '.' + key, 'Лишний ключ.');
      }
      const heading = asTrimmed(item.heading);
      if (!heading) add(base + '.heading', 'heading обязателен.');
      else if (heading.length > 200) add(base + '.heading', 'heading длиннее 200 символов.');
      const bullets: string[] = [];
      if (item.bullets !== undefined) {
        if (!Array.isArray(item.bullets)) add(base + '.bullets', 'bullets должен быть массивом.');
        else if (item.bullets.length > 8) add(base + '.bullets', 'Не больше 8 тезисов на слайд.');
        else {
          item.bullets.forEach((b, i) => {
            const text = asTrimmed(b);
            if (!text) add(base + '.bullets[' + i + ']', 'Пустой тезис.');
            else if (text.length > 250) add(base + '.bullets[' + i + ']', 'Тезис длиннее 250 символов.');
            else bullets.push(text);
          });
        }
      }
      const notes = item.notes === undefined ? undefined : asTrimmed(item.notes) ?? '';
      if (notes && notes.length > 1000) add(base + '.notes', 'notes длиннее 1000 символов.');
      totalText += (heading?.length ?? 0) + bullets.join('').length + (notes?.length ?? 0);
      slides.push({
        layout: 'title-content',
        ...(heading ? { heading } : {}),
        ...(bullets.length ? { bullets } : {}),
        ...(notes ? { notes } : {}),
      });
    });
  }
  if (totalText > 30_000) add('$.slides', 'Слишком много текста (лимит 30000 символов).');
  if (issues.length > 0 || !title || !filename) {
    return { ok: false, message: firstIssues(issues) || 'Некорректные аргументы.' };
  }
  return {
    ok: true,
    value: {
      title,
      filename,
      ...(subtitle ? { subtitle } : {}),
      slides,
    },
  };
}

let cachedPdfFont: Uint8Array | null = null;

async function loadPdfFont(): Promise<Uint8Array> {
  if (cachedPdfFont) return cachedPdfFont;
  try {
    const bytes = await readFile(path.join(process.cwd(), 'public', 'fonts', 'dejavu-sans.ttf'));
    cachedPdfFont = new Uint8Array(bytes);
    return cachedPdfFont;
  } catch {
    // На Vercel public может не попасть в serverless-бандл — тянем с нашего же домена.
  }
  const base = (process.env.NEXT_PUBLIC_WEBAPP_URL || 'https://onitask.vercel.app').replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(base + '/fonts/dejavu-sans.ttf', { signal: controller.signal });
    if (!res.ok) throw new Error('font_http_' + res.status);
    const ab = await res.arrayBuffer();
    const bytes = new Uint8Array(ab);
    if (bytes.length < 1024) throw new Error('font_empty');
    cachedPdfFont = bytes;
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

function hasMagic(bytes: Uint8Array, kind: AssistantFileToolName): boolean {
  if (kind === 'create_pdf') {
    return (
      bytes.length > 4 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46
    );
  }
  return (
    bytes.length > 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

export interface GeneratedAssistantFile {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  kind: AssistantFileToolName;
}

export type GenerateAssistantFileResult =
  | { ok: true; file: GeneratedAssistantFile }
  | { ok: false; error: string; message: string };

export async function generateAssistantFile(
  toolName: AssistantFileToolName,
  args: Record<string, unknown>,
): Promise<GenerateAssistantFileResult> {
  try {
    let filename: string;
    let bytes: Uint8Array;

    if (toolName === 'create_xlsx') {
      const validation = validateXlsx(args);
      if (!validation.ok) return { ok: false, error: 'invalid_arguments', message: validation.message };
      filename = validation.value.filename;
      bytes = await renderXlsxWithLib(ExcelJS as never, validation.value);
    } else if (toolName === 'create_docx') {
      const validation = validateSections(args, 'docx');
      if (!validation.ok) return { ok: false, error: 'invalid_arguments', message: validation.message };
      filename = (validation.value as CreateDocxInput).filename;
      bytes = await renderDocxWithLib(docxLib as never, validation.value as CreateDocxInput);
    } else if (toolName === 'create_pdf') {
      const validation = validateSections(args, 'pdf');
      if (!validation.ok) return { ok: false, error: 'invalid_arguments', message: validation.message };
      filename = (validation.value as CreatePdfInput).filename;
      const fontBytes = await loadPdfFont();
      const fontkit =
        (fontkitModule as unknown as { default?: unknown }).default ?? (fontkitModule as unknown);
      bytes = await renderPdfWithLib(
        { PDFDocument: (pdfLibModule as any).PDFDocument, rgb: (pdfLibModule as any).rgb },
        fontkit,
        fontBytes,
        validation.value as CreatePdfInput,
      );
    } else {
      const validation = validatePptx(args);
      if (!validation.ok) return { ok: false, error: 'invalid_arguments', message: validation.message };
      filename = validation.value.filename;
      bytes = await renderPptxWithLib(PptxGenJS as never, validation.value);
    }

    if (!bytes || bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
      return { ok: false, error: 'file_too_large', message: 'Файл пустой или больше 10 МБ.' };
    }
    if (!hasMagic(bytes, toolName)) {
      return { ok: false, error: 'render_failed', message: 'Не удалось собрать корректный файл.' };
    }
    return {
      ok: true,
      file: { filename, mimeType: MIME_BY_EXT[toolName], bytes, kind: toolName },
    };
  } catch (err) {
    console.error(
      '[Assistant] file render failed:',
      toolName,
      err instanceof Error ? err.message : 'unknown',
    );
    return { ok: false, error: 'render_failed', message: 'Не удалось собрать файл.' };
  }
}

export const ASSISTANT_FILE_TOOL_DEFINITIONS: Record<AssistantFileToolName, ProviderToolDef> = {
  create_xlsx: {
    name: 'create_xlsx',
    description:
      'Создать книгу .xlsx (до 5 листов, 500 строк на лист, 20 колонок, 5000 ячеек) и приложить её к ответу в чат. Ячейки — строка (до 300 символов), число, boolean или null. Компактно, без длинных абзацев.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['filename', 'sheets'],
      properties: {
        filename: { type: 'string', minLength: 1, description: 'Имя файла с расширением .xlsx' },
        sheets: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'rows'],
            properties: {
              name: { type: 'string', description: 'Имя листа (до 31 символа)' },
              headers: { type: 'array', items: { type: 'string' }, maxItems: 20 },
              rows: {
                type: 'array',
                maxItems: 500,
                items: {
                  type: 'array',
                  maxItems: 20,
                  items: {
                    anyOf: [
                      { type: 'string' },
                      { type: 'number' },
                      { type: 'boolean' },
                      { type: 'null' },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  create_docx: {
    name: 'create_docx',
    description:
      'Создать документ .docx (до 20 секций) и приложить его к ответу в чат. Вход: title, filename (.docx), sections[] ({heading?, paragraphs?: string[], bullets?: string[]}).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'filename', 'sections'],
      properties: {
        title: { type: 'string', maxLength: 200 },
        filename: { type: 'string', description: 'Имя файла с расширением .docx' },
        sections: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              heading: { type: 'string', maxLength: 200 },
              paragraphs: { type: 'array', items: { type: 'string' }, maxItems: 30 },
              bullets: { type: 'array', items: { type: 'string' }, maxItems: 30 },
            },
          },
        },
      },
    },
  },
  create_pdf: {
    name: 'create_pdf',
    description:
      'Создать документ .pdf с кириллицей (до 20 секций) и приложить его к ответу в чат. Вход: title, filename (.pdf), sections[] ({heading?, paragraphs?: string[], bullets?: string[]}).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'filename', 'sections'],
      properties: {
        title: { type: 'string', maxLength: 200 },
        filename: { type: 'string', description: 'Имя файла с расширением .pdf' },
        sections: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              heading: { type: 'string', maxLength: 200 },
              paragraphs: { type: 'array', items: { type: 'string' }, maxItems: 30 },
              bullets: { type: 'array', items: { type: 'string' }, maxItems: 30 },
            },
          },
        },
      },
    },
  },
  create_pptx: {
    name: 'create_pptx',
    description:
      'Создать презентацию .pptx и приложить её к ответу в чат. Титульный слайд создаётся автоматически из title/subtitle; slides[] — содержательные слайды (heading, bullets до 8, notes?). Максимум 12 слайдов.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'filename', 'slides'],
      properties: {
        title: { type: 'string', maxLength: 200 },
        subtitle: { type: 'string', maxLength: 300 },
        filename: { type: 'string', description: 'Имя файла с расширением .pptx' },
        slides: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['heading'],
            properties: {
              heading: { type: 'string', maxLength: 200 },
              bullets: { type: 'array', items: { type: 'string' }, maxItems: 8 },
              notes: { type: 'string', maxLength: 1000 },
            },
          },
        },
      },
    },
  },
};
