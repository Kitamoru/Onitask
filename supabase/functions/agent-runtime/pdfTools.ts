// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pdfTools.ts
//
// ONIT-66: инструмент create_pdf для цикла hosted-агента.
// Чистый модуль без esm.sh: JSON-схема, строгая валидация входа, фабрика с
// инъекцией рендерера и fallback на печатный HTML, если PDF-рендерер
// недоступен (нет шрифта/лимит бандла). Возвращает только attachment_id.

import {
  MAX_FILENAME_LENGTH,
  extensionOf,
  sanitizeFilename,
} from './attachments.ts';
import { MAX_ARTIFACT_BYTES, uploadGeneratedArtifact } from './persistAttachments.ts';
import type { ToolDefinition, ToolExecutionResult } from './toolRegistry.ts';
import {
  renderPrintableHtml,
  type CreatePdfInput,
  type CreatePdfSection,
} from './pdfBuilder.ts';

export const CREATE_PDF_TOOL_NAME = 'create_pdf';
export const MAX_PDF_SECTIONS = 30;
export const MAX_PDF_TITLE_LENGTH = 200;
export const MAX_PDF_SECTION_HEADING = 200;
export const MAX_PDF_PARAGRAPHS_PER_SECTION = 50;
export const MAX_PDF_PARAGRAPH_LENGTH = 5000;
export const MAX_PDF_BULLETS_PER_SECTION = 50;
export const MAX_PDF_BULLET_LENGTH = 1000;
export const MAX_PDF_TOTAL_TEXT = 50_000;

const SECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    heading: { type: 'string', minLength: 1, maxLength: MAX_PDF_SECTION_HEADING },
    paragraphs: {
      type: 'array',
      maxItems: MAX_PDF_PARAGRAPHS_PER_SECTION,
      items: { type: 'string', minLength: 1, maxLength: MAX_PDF_PARAGRAPH_LENGTH },
    },
    bullets: {
      type: 'array',
      maxItems: MAX_PDF_BULLETS_PER_SECTION,
      items: { type: 'string', minLength: 1, maxLength: MAX_PDF_BULLET_LENGTH },
    },
  },
};

export const CREATE_PDF_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'filename', 'sections'],
  properties: {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PDF_TITLE_LENGTH,
      description: 'Заголовок документа',
    },
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FILENAME_LENGTH,
      description: 'Имя файла с расширением .pdf (без пути)',
    },
    sections: {
      type: 'array',
      maxItems: MAX_PDF_SECTIONS,
      items: SECTION_SCHEMA,
      description: 'Секции документа: { heading?, paragraphs?: string[], bullets?: string[] }',
    },
  },
};

export const CREATE_PDF_DESCRIPTION =
  'Создать документ .pdf на сервере и вернуть attachment_id. ' +
  'Вход: title, filename (обязательно .pdf), sections[] ({heading?, paragraphs?: string[], bullets?: string[]}). ' +
  'Кириллица поддерживается. Если PDF-рендерер недоступен, вернётся печатный .html с тем же attachment_id-контрактом. ' +
  'После успеха передай attachment_id в submit_result.attachment_ids — путь в бакете модели не возвращается. ' +
  'Лимиты: до 30 секций, до 50 абзацев/буллетов на секцию, файл до 10 МБ.';

export interface CreatePdfIssue {
  path: string;
  message: string;
}

export type CreatePdfValidation =
  | { ok: true; value: CreatePdfInput }
  | { ok: false; issues: CreatePdfIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function validateCreatePdfArgs(raw: unknown): CreatePdfValidation {
  const issues: CreatePdfIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент create_pdf должен быть объектом.' }] };
  }
  const allowedRoot = new Set(['title', 'filename', 'sections']);
  for (const key of Object.keys(raw)) {
    if (!allowedRoot.has(key)) add(`$.${key}`, 'Лишний ключ — схема create_pdf его не допускает.');
  }

  const titleRaw = asTrimmed(raw.title);
  if (!titleRaw) add('$.title', 'title обязателен.');
  else if (titleRaw.length > MAX_PDF_TITLE_LENGTH) {
    add('$.title', `title длиннее ${MAX_PDF_TITLE_LENGTH} символов.`);
  }

  const filenameRaw = asTrimmed(raw.filename);
  let filenameOk = false;
  if (!filenameRaw) {
    add('$.filename', 'filename обязателен.');
  } else if (filenameRaw.length > MAX_FILENAME_LENGTH) {
    add('$.filename', `filename длиннее ${MAX_FILENAME_LENGTH} символов.`);
  } else if (sanitizeFilename(filenameRaw) !== filenameRaw) {
    add('$.filename', 'filename не должен содержать путь.');
  } else if (extensionOf(filenameRaw) !== 'pdf') {
    add('$.filename', 'filename должен оканчиваться на .pdf.');
  } else {
    filenameOk = true;
  }

  const sections: CreatePdfSection[] = [];
  let totalText = titleRaw?.length ?? 0;
  if (!Array.isArray(raw.sections)) {
    add('$.sections', 'sections должен быть массивом.');
  } else {
    if (raw.sections.length > MAX_PDF_SECTIONS) {
      add('$.sections', `Не больше ${MAX_PDF_SECTIONS} секций.`);
    }
    raw.sections.forEach((item, index) => {
      const base = `$.sections[${index}]`;
      if (!isPlainObject(item)) {
        add(base, 'Секция должна быть объектом.');
        return;
      }
      for (const key of Object.keys(item)) {
        if (!['heading', 'paragraphs', 'bullets'].includes(key)) {
          add(`${base}.${key}`, 'Лишний ключ секции.');
        }
      }
      const section: CreatePdfSection = {};
      let hasContent = false;

      if (item.heading !== undefined) {
        const heading = asTrimmed(item.heading);
        if (!heading) add(`${base}.heading`, 'heading не может быть пустым.');
        else if (heading.length > MAX_PDF_SECTION_HEADING) {
          add(`${base}.heading`, `heading длиннее ${MAX_PDF_SECTION_HEADING} символов.`);
        } else {
          section.heading = heading;
          totalText += heading.length;
          hasContent = true;
        }
      }

      const parseList = (
        field: 'paragraphs' | 'bullets',
        maxItems: number,
        maxLen: number,
      ) => {
        const value = item[field];
        if (value === undefined) return;
        if (!Array.isArray(value)) {
          add(`${base}.${field}`, `${field} должен быть массивом строк.`);
          return;
        }
        if (value.length > maxItems) {
          add(`${base}.${field}`, `Не больше ${maxItems} элементов в ${field}.`);
        }
        const result: string[] = [];
        value.forEach((entry, i) => {
          const text = asTrimmed(entry);
          if (!text) {
            add(`${base}.${field}[${i}]`, 'Строка не может быть пустой.');
          } else if (text.length > maxLen) {
            add(`${base}.${field}[${i}]`, `Строка длиннее ${maxLen} символов.`);
          } else {
            result.push(text);
            totalText += text.length;
            hasContent = true;
          }
        });
        if (result.length > 0) section[field] = result;
      };
      parseList('paragraphs', MAX_PDF_PARAGRAPHS_PER_SECTION, MAX_PDF_PARAGRAPH_LENGTH);
      parseList('bullets', MAX_PDF_BULLETS_PER_SECTION, MAX_PDF_BULLET_LENGTH);

      if (!hasContent) add(base, 'Секция должна содержать heading, paragraphs или bullets.');
      sections.push(section);
    });
  }

  if (totalText > MAX_PDF_TOTAL_TEXT) {
    add('$.sections', `Суммарный текст документа длиннее ${MAX_PDF_TOTAL_TEXT} символов.`);
  }

  if (issues.length > 0 || !titleRaw || !filenameRaw || !filenameOk) {
    return { ok: false, issues };
  }
  return { ok: true, value: { title: titleRaw, filename: filenameRaw, sections } };
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

function htmlFilenameFor(filename: string): string {
  const base = filename.replace(/\.pdf$/i, '');
  const suffix = '.html';
  const room = MAX_FILENAME_LENGTH - suffix.length;
  return `${base.slice(0, Math.max(1, room))}${suffix}`;
}

export interface CreatePdfToolOptions {
  render: (input: CreatePdfInput) => Promise<Uint8Array | ArrayBuffer | ArrayLike<number>>;
}

export function createPdfTool(options: CreatePdfToolOptions): ToolDefinition {
  return {
    name: CREATE_PDF_TOOL_NAME,
    description: CREATE_PDF_DESCRIPTION,
    parameters: CREATE_PDF_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateCreatePdfArgs(args);
      if (!validation.ok) {
        return { ok: false, error: 'invalid_arguments', issues: validation.issues };
      }
      const input = validation.value;
      let bytes: Uint8Array;
      let format: 'pdf' | 'html' = 'pdf';
      let uploadFilename = input.filename;
      try {
        bytes = toBytes(await options.render(input));
      } catch (err) {
        const unavailable =
          err && typeof err === 'object' && (err as { code?: unknown }).code === 'pdf_unavailable';
        if (!unavailable) {
          return {
            ok: false,
            error: 'tool_failed',
            message: err instanceof Error ? err.message : String(err),
          };
        }
        format = 'html';
        uploadFilename = htmlFilenameFor(input.filename);
        bytes = renderPrintableHtml(input);
      }

      if (bytes.length === 0) {
        return { ok: false, error: 'empty_document', message: 'Документ пустой.' };
      }
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return {
          ok: false,
          error: 'file_too_large',
          message: `Документ больше 10 МБ (${bytes.length} байт).`,
        };
      }
      if (
        format === 'pdf' &&
        !(
          bytes.length >= 5 &&
          bytes[0] === 0x25 &&
          bytes[1] === 0x50 &&
          bytes[2] === 0x44 &&
          bytes[3] === 0x46 &&
          bytes[4] === 0x2d
        )
      ) {
        return {
          ok: false,
          error: 'invalid_pdf_bytes',
          message: 'Сгенерированные байты не являются PDF (нет сигнатуры %PDF-).',
        };
      }
      const uploaded = await uploadGeneratedArtifact(ctx.supabase, {
        workspaceId: ctx.workspaceId,
        taskId: ctx.taskId,
        executionId: ctx.executionId,
        filename: uploadFilename,
        bytes,
        uploadedBy: ctx.uploadedBy ?? null,
      });
      if (!uploaded.ok || !uploaded.attachment) {
        return {
          ok: false,
          error: 'upload_failed',
          message: uploaded.error ?? 'Не удалось сохранить документ.',
        };
      }
      return {
        ok: true,
        attachment_id: uploaded.attachment.id,
        filename: uploaded.attachment.filename,
        format,
      };
    },
  };
}
