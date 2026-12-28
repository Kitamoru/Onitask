// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxTools.ts
//
// ONIT-67: инструмент create_pptx для цикла hosted-агента.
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
import type { CreatePptxInput, CreatePptxSlide } from './pptxBuilder.ts';

export const CREATE_PPTX_TOOL_NAME = 'create_pptx';
export const MAX_PPTX_SLIDES = 30;
export const MAX_PPTX_TITLE_LENGTH = 200;
export const MAX_PPTX_SLIDE_HEADING = 200;
export const MAX_PPTX_BULLETS_PER_SLIDE = 20;
export const MAX_PPTX_BULLET_LENGTH = 500;
export const MAX_PPTX_TOTAL_TEXT = 30_000;

const SLIDE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    heading: { type: 'string', minLength: 1, maxLength: MAX_PPTX_SLIDE_HEADING },
    bullets: {
      type: 'array',
      maxItems: MAX_PPTX_BULLETS_PER_SLIDE,
      items: { type: 'string', minLength: 1, maxLength: MAX_PPTX_BULLET_LENGTH },
    },
  },
};

export const CREATE_PPTX_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'filename', 'slides'],
  properties: {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PPTX_TITLE_LENGTH,
      description: 'Заголовок презентации (титульный слайд)',
    },
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FILENAME_LENGTH,
      description: 'Имя файла с расширением .pptx (без пути)',
    },
    slides: {
      type: 'array',
      maxItems: MAX_PPTX_SLIDES,
      items: SLIDE_SCHEMA,
      description: 'Слайды: { heading?, bullets?: string[] }',
    },
  },
};

export const CREATE_PPTX_DESCRIPTION =
  'Создать презентацию .pptx на сервере и вернуть attachment_id. ' +
  'Вход: title, filename (обязательно .pptx), slides[] ({ heading?, bullets?: string[] }). ' +
  'После успеха передай attachment_id в submit_result.attachment_ids — путь в бакете модели не возвращается. ' +
  'Лимиты: до 30 слайдов, 20 буллитов на слайд, 30 000 символов суммарно, файл до 2 МБ.';

export interface CreatePptxIssue {
  path: string;
  message: string;
}

export type CreatePptxValidation =
  | { ok: true; value: CreatePptxInput }
  | { ok: false; issues: CreatePptxIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function validateCreatePptxArgs(raw: unknown): CreatePptxValidation {
  const issues: CreatePptxIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент create_pptx должен быть объектом.' }] };
  }
  const allowedRoot = new Set(['title', 'filename', 'slides']);
  for (const key of Object.keys(raw)) {
    if (!allowedRoot.has(key)) add(`$.${key}`, 'Лишний ключ — схема create_pptx его не допускает.');
  }

  const titleRaw = asTrimmed(raw.title);
  if (!titleRaw) add('$.title', 'title обязателен.');
  else if (titleRaw.length > MAX_PPTX_TITLE_LENGTH) {
    add('$.title', `title длиннее ${MAX_PPTX_TITLE_LENGTH} символов.`);
  }

  const filenameRaw = asTrimmed(raw.filename);
  let filenameOk = false;
  if (!filenameRaw) {
    add('$.filename', 'filename обязателен.');
  } else if (filenameRaw.length > MAX_FILENAME_LENGTH) {
    add('$.filename', `filename длиннее ${MAX_FILENAME_LENGTH} символов.`);
  } else if (sanitizeFilename(filenameRaw) !== filenameRaw) {
    add('$.filename', 'filename не должен содержать путь.');
  } else if (extensionOf(filenameRaw) !== 'pptx') {
    add('$.filename', 'filename должен оканчиваться на .pptx.');
  } else {
    filenameOk = true;
  }

  const slides: CreatePptxSlide[] = [];
  let totalText = titleRaw?.length ?? 0;
  if (!Array.isArray(raw.slides)) {
    add('$.slides', 'slides должен быть массивом.');
  } else {
    if (raw.slides.length === 0) add('$.slides', 'Нужен хотя бы один слайд.');
    if (raw.slides.length > MAX_PPTX_SLIDES) {
      add('$.slides', `Не больше ${MAX_PPTX_SLIDES} слайдов.`);
    }
    raw.slides.forEach((item, index) => {
      const base = `$.slides[${index}]`;
      if (!isPlainObject(item)) {
        add(base, 'Слайд должен быть объектом.');
        return;
      }
      for (const key of Object.keys(item)) {
        if (!['heading', 'bullets'].includes(key)) {
          add(`${base}.${key}`, 'Лишний ключ слайда.');
        }
      }
      const slide: CreatePptxSlide = {};
      let hasContent = false;

      if (item.heading !== undefined) {
        const heading = asTrimmed(item.heading);
        if (!heading) add(`${base}.heading`, 'heading не может быть пустым.');
        else if (heading.length > MAX_PPTX_SLIDE_HEADING) {
          add(`${base}.heading`, `heading длиннее ${MAX_PPTX_SLIDE_HEADING} символов.`);
        } else {
          slide.heading = heading;
          totalText += heading.length;
          hasContent = true;
        }
      }

      if (item.bullets !== undefined) {
        if (!Array.isArray(item.bullets)) {
          add(`${base}.bullets`, 'bullets должен быть массивом строк.');
        } else {
          if (item.bullets.length > MAX_PPTX_BULLETS_PER_SLIDE) {
            add(`${base}.bullets`, `Не больше ${MAX_PPTX_BULLETS_PER_SLIDE} буллитов на слайд.`);
          }
          const parsed: string[] = [];
          item.bullets.forEach((entry, i) => {
            const text = asTrimmed(entry);
            if (!text) {
              add(`${base}.bullets[${i}]`, 'Буллит не может быть пустым.');
            } else if (text.length > MAX_PPTX_BULLET_LENGTH) {
              add(`${base}.bullets[${i}]`, `Буллит длиннее ${MAX_PPTX_BULLET_LENGTH} символов.`);
            } else {
              parsed.push(text);
              totalText += text.length;
              hasContent = true;
            }
          });
          if (parsed.length > 0) slide.bullets = parsed;
        }
      }

      if (!hasContent) add(base, 'Слайд должен содержать heading или bullets.');
      slides.push(slide);
    });
  }

  if (totalText > MAX_PPTX_TOTAL_TEXT) {
    add('$.slides', `Суммарный текст презентации длиннее ${MAX_PPTX_TOTAL_TEXT} символов.`);
  }

  if (issues.length > 0 || !titleRaw || !filenameRaw || !filenameOk) {
    return { ok: false, issues };
  }
  return { ok: true, value: { title: titleRaw, filename: filenameRaw, slides } };
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

export interface CreatePptxToolOptions {
  render: (input: CreatePptxInput) => Promise<Uint8Array | ArrayBuffer | ArrayLike<number>>;
}

export function createPptxTool(options: CreatePptxToolOptions): ToolDefinition {
  return {
    name: CREATE_PPTX_TOOL_NAME,
    description: CREATE_PPTX_DESCRIPTION,
    parameters: CREATE_PPTX_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateCreatePptxArgs(args);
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
        return { ok: false, error: 'empty_document', message: 'Презентация пустая.' };
      }
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return {
          ok: false,
          error: 'file_too_large',
          message: `Презентация больше 2 МБ (${bytes.length} байт).`,
        };
      }
      if (!(bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) {
        return {
          ok: false,
          error: 'invalid_pptx_bytes',
          message: 'Сгенерированные байты не являются pptx (нет сигнатуры PK).',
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
          message: uploaded.error ?? 'Не удалось сохранить презентацию.',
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
