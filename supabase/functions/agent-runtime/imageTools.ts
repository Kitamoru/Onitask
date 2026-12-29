// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/imageTools.ts
//
// ONIT · generate_image: платформенный инструмент генерации изображений.
// Провайдер (MiniMax image-01) инжектируется; секрет платформы читает
// runtimeTools/runtimeToolSet, ключ LLM-коннектора не используется.

import { MAX_FILENAME_LENGTH, extensionOf, sanitizeFilename } from './attachments.ts';
import { uploadGeneratedArtifact } from './persistAttachments.ts';
import {
  IMAGE_ASPECT_RATIOS,
  IMAGE_GENERATION_TIMEOUT_MS,
  MAX_GENERATED_IMAGE_BYTES,
  detectImageMime,
  type ImageAspectRatio,
  type ImageGenerationProvider,
} from './imageGeneration.ts';
import type { ToolDefinition, ToolExecutionResult } from './toolRegistry.ts';

export const GENERATE_IMAGE_TOOL_NAME = 'generate_image';
export const MAX_IMAGE_PROMPT_LENGTH = 1500;
export const MIN_TOOL_BUDGET_MS = 2000;

export const GENERATE_IMAGE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_IMAGE_PROMPT_LENGTH,
      description: 'Подробное описание изображения (сюжет, стиль, композиция, без текста на картинке)',
    },
    aspect_ratio: {
      type: 'string',
      enum: [...IMAGE_ASPECT_RATIOS],
      description: 'Соотношение сторон: 16:9 (по умолчанию), 4:3, 1:1, 3:4 или 9:16',
    },
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FILENAME_LENGTH,
      description: 'Необязательное имя файла .png/.jpg (без пути)',
    },
  },
};

export const GENERATE_IMAGE_DESCRIPTION =
  'Сгенерировать одно изображение (PNG/JPEG) на сервере и вернуть attachment_id. ' +
  'Вход: prompt (1–1500), aspect_ratio? (16:9|4:3|1:1|3:4|9:16), filename? (.png/.jpg). ' +
  'Используй экономно: не более 1–2 изображений на задачу. Результат передавай в create_pptx.image.attachment_id или submit_result.attachment_ids. ' +
  'Лимиты: до 2 вызовов за прогон, файл до 2 МБ, до 45 секунд на вызов.';

export interface GenerateImageIssue {
  path: string;
  message: string;
}

export interface GenerateImageInput {
  prompt: string;
  aspectRatio: ImageAspectRatio;
  filename?: string;
}

export type GenerateImageValidation =
  | { ok: true; value: GenerateImageInput }
  | { ok: false; issues: GenerateImageIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function validateGenerateImageArgs(raw: unknown): GenerateImageValidation {
  const issues: GenerateImageIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент generate_image должен быть объектом.' }] };
  }
  const allowed = new Set(['prompt', 'aspect_ratio', 'filename']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) add(`$.${key}`, 'Лишний ключ — схема generate_image его не допускает.');
  }

  const prompt = asTrimmed(raw.prompt);
  if (!prompt) add('$.prompt', 'prompt обязателен.');
  else if (prompt.length > MAX_IMAGE_PROMPT_LENGTH) {
    add('$.prompt', `prompt длиннее ${MAX_IMAGE_PROMPT_LENGTH} символов.`);
  }

  let aspectRatio: ImageAspectRatio = '16:9';
  if (raw.aspect_ratio !== undefined) {
    if (
      typeof raw.aspect_ratio !== 'string' ||
      !(IMAGE_ASPECT_RATIOS as readonly string[]).includes(raw.aspect_ratio)
    ) {
      add('$.aspect_ratio', `aspect_ratio должен быть одним из: ${IMAGE_ASPECT_RATIOS.join(', ')}.`);
    } else {
      aspectRatio = raw.aspect_ratio as ImageAspectRatio;
    }
  }

  let filename: string | undefined;
  if (raw.filename !== undefined) {
    const candidate = asTrimmed(raw.filename);
    if (!candidate) {
      add('$.filename', 'filename не может быть пустым.');
    } else if (candidate.length > MAX_FILENAME_LENGTH) {
      add('$.filename', `filename длиннее ${MAX_FILENAME_LENGTH} символов.`);
    } else if (sanitizeFilename(candidate) !== candidate) {
      add('$.filename', 'filename не должен содержать путь.');
    } else if (!['png', 'jpg', 'jpeg'].includes(extensionOf(candidate))) {
      add('$.filename', 'filename должен оканчиваться на .png, .jpg или .jpeg.');
    } else {
      filename = candidate;
    }
  }

  if (issues.length > 0 || !prompt) return { ok: false, issues };
  return {
    ok: true,
    value: {
      prompt,
      aspectRatio,
      ...(filename ? { filename } : {}),
    },
  };
}

export interface GenerateImageToolOptions {
  provider: ImageGenerationProvider;
  now?: () => number;
}

export function createGenerateImageTool(options: GenerateImageToolOptions): ToolDefinition {
  const now = options.now ?? (() => Date.now());
  return {
    name: GENERATE_IMAGE_TOOL_NAME,
    description: GENERATE_IMAGE_DESCRIPTION,
    parameters: GENERATE_IMAGE_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateGenerateImageArgs(args);
      if (!validation.ok) {
        return { ok: false, error: 'invalid_arguments', issues: validation.issues };
      }
      const input = validation.value;
      const deadlineAt = typeof ctx.deadlineAt === 'number' ? ctx.deadlineAt : null;
      if (deadlineAt !== null && deadlineAt - now() < MIN_TOOL_BUDGET_MS) {
        return {
          ok: false,
          error: 'image_timeout',
          message: 'Недостаточно времени прогона для генерации изображения.',
        };
      }
      let timeoutMs = IMAGE_GENERATION_TIMEOUT_MS;
      if (deadlineAt !== null) {
        timeoutMs = Math.min(timeoutMs, deadlineAt - now() - MIN_TOOL_BUDGET_MS);
      }
      if (timeoutMs <= 0) {
        return {
          ok: false,
          error: 'image_timeout',
          message: 'Недостаточно времени прогона для генерации изображения.',
        };
      }

      let result;
      try {
        result = await options.provider.generate({
          prompt: input.prompt,
          aspectRatio: input.aspectRatio,
          timeoutMs,
        });
      } catch (err) {
        return {
          ok: false,
          error: 'image_generation_failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (!result.ok) {
        return {
          ok: false,
          error: result.error,
          message: result.message,
          ...(typeof result.status === 'number' ? { status: result.status } : {}),
        };
      }

      const image = result.image;
      if (!image || !(image.bytes instanceof Uint8Array) || image.bytes.length === 0) {
        return { ok: false, error: 'image_generation_failed', message: 'Провайдер вернул пустое изображение.' };
      }
      if (image.bytes.length > MAX_GENERATED_IMAGE_BYTES) {
        return {
          ok: false,
          error: 'image_generation_failed',
          message: `Изображение больше 2 МБ (${image.bytes.length} байт).`,
        };
      }
      const mimeType = detectImageMime(image.bytes);
      if (!mimeType) {
        return {
          ok: false,
          error: 'image_generation_failed',
          message: 'Провайдер вернул файл неизвестного формата (ожидается PNG или JPEG).',
        };
      }
      const ext = mimeType === 'image/png' ? 'png' : 'jpg';
      let filename: string;
      if (input.filename) {
        const base = input.filename.replace(/\.(png|jpe?g)$/i, '');
        filename = sanitizeFilename(`${base}.${ext}`);
      } else {
        const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID().slice(0, 8)
          : Math.random().toString(36).slice(2, 10);
        filename = `image-${random}.${ext}`;
      }

      const uploaded = await uploadGeneratedArtifact(ctx.supabase, {
        workspaceId: ctx.workspaceId,
        taskId: ctx.taskId,
        executionId: ctx.executionId,
        filename,
        bytes: image.bytes,
        uploadedBy: ctx.uploadedBy ?? null,
      });
      if (!uploaded.ok || !uploaded.attachment) {
        return {
          ok: false,
          error: 'upload_failed',
          message: uploaded.error ?? 'Не удалось сохранить изображение.',
        };
      }
      return {
        ok: true,
        attachment_id: uploaded.attachment.id,
        filename: uploaded.attachment.filename,
        mime_type: mimeType,
        ...(typeof image.width === 'number' ? { width: image.width } : {}),
        ...(typeof image.height === 'number' ? { height: image.height } : {}),
        provider: image.provider ?? options.provider.name,
      };
    },
  };
}
