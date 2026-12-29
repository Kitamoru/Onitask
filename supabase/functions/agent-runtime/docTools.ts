// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/docTools.ts
//
// ONIT-64: инструмент create_docx для цикла hosted-агента.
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
import type { CreateDocxInput, CreateDocxSection } from './docxBuilder.ts';

export const CREATE_DOCX_TOOL_NAME = 'create_docx';
export const MAX_DOCX_SECTIONS = 30;
export const MAX_DOCX_TITLE_LENGTH = 200;
export const MAX_DOCX_SECTION_HEADING = 200;
export const MAX_DOCX_PARAGRAPHS_PER_SECTION = 50;
export const MAX_DOCX_PARAGRAPH_LENGTH = 5000;
export const MAX_DOCX_BULLETS_PER_SECTION = 50;
export const MAX_DOCX_BULLET_LENGTH = 1000;
export const MAX_DOCX_TOTAL_TEXT = 50_000;

const SECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    heading: { type: 'string', minLength: 1, maxLength: MAX_DOCX_SECTION_HEADING },
    paragraphs: {
      type: 'array',
      maxItems: MAX_DOCX_PARAGRAPHS_PER_SECTION,
      items: { type: 'string', minLength: 1, maxLength: MAX_DOCX_PARAGRAPH_LENGTH },
    },
    bullets: {
      type: 'array',
      maxItems: MAX_DOCX_BULLETS_PER_SECTION,
      items: { type: 'string', minLength: 1, maxLength: MAX_DOCX_BULLET_LENGTH },
    },
  },
};

export const CREATE_DOCX_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'filename', 'sections'],
  properties: {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_DOCX_TITLE_LENGTH,
      description: 'Заголовок документа',
    },
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FILENAME_LENGTH,
      description: 'Имя файла с расширением .docx (без пути)',
    },
    sections: {
      type: 'array',
      maxItems: MAX_DOCX_SECTIONS,
      items: SECTION_SCHEMA,
      description:
        'Секции документа: { heading?, paragraphs?: string[], bullets?: string[] }',
    },
  },
};

export const CREATE_DOCX_DESCRIPTION =
  'Создать документ .docx на сервере и вернуть attachment_id. ' +
  'Вход: title, filename (обязательно .docx), sections[] ({heading?, paragraphs?: string[], bullets?: string[]}). ' +
  'После успеха передай attachment_id в submit_result.attachment_ids — путь в бакете модели не возвращается. ' +
  'Лимиты: до 30 секций, до 50 абзацев/буллетов на секцию, файл до 10 МБ.';

export interface CreateDocxIssue {
  path: string;
  message: string;
}

export type CreateDocxValidation =
  | { ok: true; value: CreateDocxInput }
  | { ok: false; issues: CreateDocxIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function validateCreateDocxArgs(raw: unknown): CreateDocxValidation {
  const issues: CreateDocxIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент create_docx должен быть объектом.' }] };
  }
  const allowedRoot = new Set(['title', 'filename', 'sections']);
  for (const key of Object.keys(raw)) {
    if (!allowedRoot.has(key)) add(`$.${key}`, 'Лишний ключ — схема create_docx его не допускает.');
  }

  const titleRaw = asTrimmed(raw.title);
  if (!titleRaw) add('$.title', 'title обязателен.');
  else if (titleRaw.length > MAX_DOCX_TITLE_LENGTH) {
    add('$.title', `title длиннее ${MAX_DOCX_TITLE_LENGTH} символов.`);
  }

  const filenameRaw = asTrimmed(raw.filename);
  let filenameOk = false;
  if (!filenameRaw) {
    add('$.filename', 'filename обязателен.');
  } else if (filenameRaw.length > MAX_FILENAME_LENGTH) {
    add('$.filename', `filename длиннее ${MAX_FILENAME_LENGTH} символов.`);
  } else if (sanitizeFilename(filenameRaw) !== filenameRaw) {
    add('$.filename', 'filename не должен содержать путь.');
  } else if (extensionOf(filenameRaw) !== 'docx') {
    add('$.filename', 'filename должен оканчиваться на .docx.');
  } else {
    filenameOk = true;
  }

  const sections: CreateDocxSection[] = [];
  let totalText = titleRaw?.length ?? 0;
  if (!Array.isArray(raw.sections)) {
    add('$.sections', 'sections должен быть массивом.');
  } else {
    if (raw.sections.length > MAX_DOCX_SECTIONS) {
      add('$.sections', `Не больше ${MAX_DOCX_SECTIONS} секций.`);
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
      const section: CreateDocxSection = {};
      let hasContent = false;

      if (item.heading !== undefined) {
        const heading = asTrimmed(item.heading);
        if (!heading) add(`${base}.heading`, 'heading не может быть пустым.');
        else if (heading.length > MAX_DOCX_SECTION_HEADING) {
          add(`${base}.heading`, `heading длиннее ${MAX_DOCX_SECTION_HEADING} символов.`);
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
      parseList('paragraphs', MAX_DOCX_PARAGRAPHS_PER_SECTION, MAX_DOCX_PARAGRAPH_LENGTH);
      parseList('bullets', MAX_DOCX_BULLETS_PER_SECTION, MAX_DOCX_BULLET_LENGTH);

      if (!hasContent) add(base, 'Секция должна содержать heading, paragraphs или bullets.');
      sections.push(section);
    });
  }

  if (totalText > MAX_DOCX_TOTAL_TEXT) {
    add('$.sections', `Суммарный текст документа длиннее ${MAX_DOCX_TOTAL_TEXT} символов.`);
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

export interface CreateDocxToolOptions {
  render: (input: CreateDocxInput) => Promise<Uint8Array | ArrayBuffer | ArrayLike<number>>;
}

export function createDocxTool(options: CreateDocxToolOptions): ToolDefinition {
  return {
    name: CREATE_DOCX_TOOL_NAME,
    description: CREATE_DOCX_DESCRIPTION,
    parameters: CREATE_DOCX_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateCreateDocxArgs(args);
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
        return { ok: false, error: 'empty_document', message: 'Документ пустой.' };
      }
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return {
          ok: false,
          error: 'file_too_large',
          message: `Документ больше 10 МБ (${bytes.length} байт).`,
        };
      }
      if (!(bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b)) {
        return {
          ok: false,
          error: 'invalid_docx_bytes',
          message: 'Сгенерированные байты не являются docx (нет сигнатуры PK).',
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
          message: uploaded.error ?? 'Не удалось сохранить документ.',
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
