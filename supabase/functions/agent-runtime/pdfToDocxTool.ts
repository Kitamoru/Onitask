// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pdfToDocxTool.ts
//
// ONIT · convert_pdf_to_docx: конвертация PDF из вложения задачи в DOCX.
// Tenancy: id + task_id + workspace_id. Байты PDF модели не передаются;
// результат сохраняется через uploadGeneratedArtifact и возвращается как
// attachment_id.

import { MAX_FILENAME_LENGTH, extensionOf, sanitizeFilename } from './attachments.ts';
import { MAX_ARTIFACT_BYTES, uploadGeneratedArtifact } from './persistAttachments.ts';
import type { ToolDefinition, ToolExecutionResult } from './toolRegistry.ts';
import {
  MAX_PDF_BYTES,
  MAX_PDF_CONVERSION_MS,
  analyzePdfBytes,
  type PdfConversionResult,
  type PdfToDocxConverter,
} from './pdfConversion.ts';

export const CONVERT_PDF_TO_DOCX_TOOL_NAME = 'convert_pdf_to_docx';
export const MAX_PDF_OUTPUT_FILENAME_LENGTH = 120;
export const MIN_TOOL_BUDGET_MS = 2000;

export const CONVERT_PDF_TO_DOCX_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['attachment_id'],
  properties: {
    attachment_id: {
      type: 'string',
      minLength: 1,
      maxLength: 100,
      description: 'UUID PDF-вложения задачи из блока task_attachments',
    },
    output_filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PDF_OUTPUT_FILENAME_LENGTH,
      description: 'Необязательное имя .docx (без пути); по умолчанию — имя PDF с .docx',
    },
  },
};

export const CONVERT_PDF_TO_DOCX_DESCRIPTION =
  'Конвертировать PDF из вложения задачи в Word (.docx) и вернуть attachment_id. ' +
  'Вход: attachment_id (из блока task_attachments), output_filename? (.docx). ' +
  'Сначала выполняется layout-конвертация, при её недоступности — текстовый режим (mode="text", без вёрстки; укажи это в details). ' +
  'Сканы без текстового слоя возвращают needs_ocr. После успеха передай attachment_id в submit_result.attachment_ids. ' +
  'Лимиты: PDF до 10 МБ и 50 страниц, DOCX до 10 МБ, до 2 конвертаций за прогон, до 40 секунд.';

export interface ConvertPdfIssue {
  path: string;
  message: string;
}

export interface ConvertPdfInput {
  attachmentId: string;
  outputFilename?: string;
}

export type ConvertPdfValidation =
  | { ok: true; value: ConvertPdfInput }
  | { ok: false; issues: ConvertPdfIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

export function validateConvertPdfArgs(raw: unknown): ConvertPdfValidation {
  const issues: ConvertPdfIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент convert_pdf_to_docx должен быть объектом.' }] };
  }
  const allowed = new Set(['attachment_id', 'output_filename']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) add('$.' + key, 'Лишний ключ — схема convert_pdf_to_docx его не допускает.');
  }
  const attachmentId = asTrimmed(raw.attachment_id);
  if (!attachmentId) add('$.attachment_id', 'attachment_id обязателен.');
  else if (attachmentId.length > 100) add('$.attachment_id', 'attachment_id длиннее 100 символов.');

  let outputFilename: string | undefined;
  if (raw.output_filename !== undefined) {
    const candidate = asTrimmed(raw.output_filename);
    if (!candidate) add('$.output_filename', 'output_filename не может быть пустым.');
    else if (candidate.length > MAX_PDF_OUTPUT_FILENAME_LENGTH) {
      add('$.output_filename', 'output_filename длиннее ' + MAX_PDF_OUTPUT_FILENAME_LENGTH + ' символов.');
    } else if (sanitizeFilename(candidate) !== candidate) {
      add('$.output_filename', 'output_filename не должен содержать путь.');
    } else if (extensionOf(candidate) !== 'docx') {
      add('$.output_filename', 'output_filename должен оканчиваться на .docx.');
    } else {
      outputFilename = candidate;
    }
  }
  if (issues.length > 0 || !attachmentId) return { ok: false, issues };
  return {
    ok: true,
    value: {
      attachmentId,
      ...(outputFilename ? { outputFilename } : {}),
    },
  };
}

async function readDownloadBytes(data: unknown): Promise<Uint8Array | null> {
  if (!data) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(data);
  if (typeof (data as { arrayBuffer?: unknown }).arrayBuffer === 'function') {
    try {
      const buffer = await (data as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }
  return null;
}

function isPdfSignature(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < 4) return false;
  return (
    (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) // %PDF
  );
}

function isDocxSignature(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < 4) return false;
  return (
    (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x05 && bytes[3] === 0x06)
  );
}

export interface ConvertPdfToolOptions {
  convert: PdfToDocxConverter;
  now?: () => number;
}

export function createPdfToDocxTool(options: ConvertPdfToolOptions): ToolDefinition {
  const now = options.now ?? (() => Date.now());
  return {
    name: CONVERT_PDF_TO_DOCX_TOOL_NAME,
    description: CONVERT_PDF_TO_DOCX_DESCRIPTION,
    parameters: CONVERT_PDF_TO_DOCX_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateConvertPdfArgs(args);
      if (!validation.ok) {
        return { ok: false, error: 'invalid_arguments', issues: validation.issues };
      }
      const input = validation.value;
      const deadlineAt = typeof ctx.deadlineAt === 'number' ? ctx.deadlineAt : null;
      if (deadlineAt !== null && deadlineAt - now() < MIN_TOOL_BUDGET_MS) {
        return {
          ok: false,
          error: 'conversion_timeout',
          message: 'Недостаточно времени прогона для конвертации PDF.',
        };
      }

      const { data: row, error: lookupError } = await ctx.supabase
        .from('task_attachments')
        .select('id, filename, mime_type, size_bytes, storage_path')
        .eq('id', input.attachmentId)
        .eq('task_id', ctx.taskId)
        .eq('workspace_id', ctx.workspaceId)
        .maybeSingle();
      if (lookupError) {
        return { ok: false, error: 'conversion_failed', message: 'Не удалось проверить вложение.' };
      }
      if (!row) {
        return { ok: false, error: 'attachment_not_found', message: 'Вложение не найдено среди вложений этой задачи.' };
      }
      const sourceFilename = typeof row.filename === 'string' ? row.filename : '';
      const mime = String(row.mime_type ?? '').toLowerCase();
      if (!(sourceFilename.toLowerCase().endsWith('.pdf') || mime === 'application/pdf')) {
        return { ok: false, error: 'not_pdf', message: 'Вложение не является PDF.' };
      }
      const declaredSize = Number(row.size_bytes ?? 0);
      if (Number.isFinite(declaredSize) && declaredSize > MAX_PDF_BYTES) {
        return { ok: false, error: 'too_large', message: 'PDF больше 10 МБ.' };
      }
      const storagePath = typeof row.storage_path === 'string' ? row.storage_path : '';
      if (!storagePath) {
        return { ok: false, error: 'conversion_failed', message: 'У вложения нет файла в хранилище.' };
      }
      const { data: downloaded, error: downloadError } = await ctx.supabase.storage
        .from('task-attachments')
        .download(storagePath);
      if (downloadError || !downloaded) {
        return { ok: false, error: 'conversion_failed', message: 'Не удалось скачать вложение.' };
      }
      const bytes = await readDownloadBytes(downloaded);
      if (!bytes || bytes.length === 0) {
        return { ok: false, error: 'pdf_corrupt', message: 'PDF пустой.' };
      }
      if (bytes.length > MAX_PDF_BYTES) {
        return { ok: false, error: 'too_large', message: 'PDF больше 10 МБ.' };
      }
      if (!isPdfSignature(bytes)) {
        return { ok: false, error: 'pdf_corrupt', message: 'Файл не является корректным PDF: нет сигнатуры %PDF-.' };
      }
      const analysis = analyzePdfBytes(bytes);
      if (!analysis.ok) {
        return { ok: false, error: analysis.error, message: analysis.message };
      }

      const startedAt = now();
      const maxMs =
        deadlineAt !== null
          ? Math.min(MAX_PDF_CONVERSION_MS, deadlineAt - startedAt - MIN_TOOL_BUDGET_MS)
          : MAX_PDF_CONVERSION_MS;
      if (maxMs <= 0) {
        return {
          ok: false,
          error: 'conversion_timeout',
          message: 'Недостаточно времени прогона для конвертации PDF.',
        };
      }
      const convertDeadline = startedAt + maxMs;
      const timeoutMs = Math.max(1, convertDeadline - now());

      const createSignedUrl = async (): Promise<string | null> => {
        try {
          const { data, error } = await ctx.supabase.storage
            .from('task-attachments')
            .createSignedUrl(storagePath, 120);
          if (error || !data || typeof data.signedUrl !== 'string' || !data.signedUrl) return null;
          return data.signedUrl;
        } catch {
          return null;
        }
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<PdfConversionResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            error: 'conversion_timeout',
            message: 'Конвертация PDF не уложилась в отведённое время.',
          });
        }, timeoutMs);
      });
      let conversion: PdfConversionResult;
      try {
        conversion = await Promise.race([
          options.convert
            .convert({
              bytes,
              filename: sourceFilename || 'document.pdf',
              deadlineAt: convertDeadline,
              createSignedUrl,
            })
            .catch(
              (): PdfConversionResult => ({
                ok: false,
                error: 'conversion_failed',
                message: 'Ошибка конвертации PDF.',
              }),
            ),
          timeoutPromise,
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (!conversion.ok) {
        return {
          ok: false,
          error: conversion.error,
          message: conversion.message,
          ...(conversion.warnings && conversion.warnings.length > 0
            ? { warnings: conversion.warnings }
            : {}),
        };
      }

      const docxBytes = conversion.bytes;
      if (!docxBytes || docxBytes.length === 0) {
        return { ok: false, error: 'conversion_failed', message: 'Получен пустой DOCX.' };
      }
      if (docxBytes.length > MAX_ARTIFACT_BYTES) {
        return { ok: false, error: 'conversion_failed', message: 'DOCX больше 10 МБ.' };
      }
      if (!isDocxSignature(docxBytes)) {
        return { ok: false, error: 'conversion_failed', message: 'Полученный файл не является корректным DOCX.' };
      }

      let outputFilename: string;
      if (input.outputFilename) {
        outputFilename = input.outputFilename;
      } else {
        const baseName = sourceFilename.replace(/\.pdf$/i, '').trim() || 'document';
        outputFilename = sanitizeFilename(baseName + '.docx');
        if (!outputFilename || extensionOf(outputFilename) !== 'docx') {
          outputFilename = 'document.docx';
        }
      }
      if (outputFilename.length > MAX_FILENAME_LENGTH) {
        return { ok: false, error: 'invalid_arguments', message: 'output_filename длиннее допустимого.' };
      }

      const uploaded = await uploadGeneratedArtifact(ctx.supabase, {
        workspaceId: ctx.workspaceId,
        taskId: ctx.taskId,
        executionId: ctx.executionId,
        filename: outputFilename,
        bytes: docxBytes,
        uploadedBy: ctx.uploadedBy ?? null,
      });
      if (!uploaded.ok || !uploaded.attachment) {
        return {
          ok: false,
          error: 'upload_failed',
          message: uploaded.error ?? 'Не удалось сохранить DOCX.',
        };
      }
      return {
        ok: true,
        attachment_id: uploaded.attachment.id,
        filename: uploaded.attachment.filename,
        mode: conversion.mode,
        ...(typeof conversion.pages === 'number' ? { pages: conversion.pages } : {}),
        ...(conversion.warnings && conversion.warnings.length > 0
          ? { warnings: conversion.warnings }
          : {}),
      };
    },
  };
}
