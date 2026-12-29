// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pdfConversion.ts
//
// ONIT · PDF -> DOCX: адаптер конвертера.
//  • Phase 2 layout: CloudConvert API (CLOUDCONVERT_API_KEY), до 40 секунд;
//  • Phase 1 text fallback: Tavily Extract по signed URL вложения + docx-сборка.
// Ключи платформенные, не логируются и не возвращаются модели.

import type { CreateDocxInput } from './docxBuilder.ts';

export const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const MAX_DOCX_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_PAGES = 50;
export const MAX_PDF_CONVERSION_MS = 40_000;
export const MIN_PDF_TEXT_CHARS = 80;
export const MAX_EXTRACTED_TEXT_CHARS = 400_000;

export type PdfConversionErrorCode =
  | 'pdf_encrypted'
  | 'pdf_corrupt'
  | 'conversion_failed'
  | 'conversion_timeout'
  | 'needs_ocr'
  | 'pdf_too_many_pages';

export type PdfConversionResult =
  | {
      ok: true;
      bytes: Uint8Array;
      mode: 'layout' | 'text';
      pages?: number;
      warnings?: string[];
    }
  | {
      ok: false;
      error: PdfConversionErrorCode;
      message: string;
      warnings?: string[];
    };

export interface PdfConversionInput {
  bytes: Uint8Array;
  filename: string;
  deadlineAt?: number | null;
  createSignedUrl: () => Promise<string | null>;
}

export interface PdfToDocxConverter {
  convert(input: PdfConversionInput): Promise<PdfConversionResult>;
}

export type PdfAnalysisResult =
  | { ok: true; pages?: number }
  | { ok: false; error: 'pdf_corrupt' | 'pdf_encrypted' | 'pdf_too_many_pages'; message: string };

function indexOfAscii(bytes: Uint8Array, text: string, start: number, end: number): number {
  const limit = Math.min(end, bytes.length) - text.length;
  for (let i = Math.max(0, start); i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < text.length; j += 1) {
      if (bytes[i + j] !== text.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function decodeLatin1(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let out = '';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const part = bytes.subarray(offset, offset + chunk);
    out += String.fromCharCode.apply(null, part as unknown as number[]);
  }
  return out;
}

/** Структурные проверки PDF до конвертации: сигнатура, шифрование, EOF, страницы. */
export function analyzePdfBytes(bytes: Uint8Array): PdfAnalysisResult {
  if (!bytes || bytes.length === 0) {
    return { ok: false, error: 'pdf_corrupt', message: 'PDF пустой.' };
  }
  const headerAt = indexOfAscii(bytes, '%PDF-', 0, Math.min(bytes.length, 1024));
  if (headerAt < 0) {
    return {
      ok: false,
      error: 'pdf_corrupt',
      message: 'Файл не является корректным PDF: нет сигнатуры %PDF-.',
    };
  }
  const latin = decodeLatin1(bytes);
  if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(latin)) {
    return {
      ok: false,
      error: 'pdf_encrypted',
      message: 'PDF защищён паролем или шифрованием — конвертация недоступна.',
    };
  }
  const tail = latin.slice(-4096);
  if (!tail.includes('%%EOF')) {
    return {
      ok: false,
      error: 'pdf_corrupt',
      message: 'PDF повреждён: не найден маркер конца файла %%EOF.',
    };
  }
  let pageObjects = 0;
  const pageRe = /\/Type\s*\/Page\b/g;
  while (pageRe.exec(latin) !== null) pageObjects += 1;
  let maxCount = 0;
  const countRe = /\/Count\s+(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = countRe.exec(latin)) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > maxCount) maxCount = value;
  }
  const pages = Math.max(pageObjects, maxCount);
  if (pages > MAX_PDF_PAGES) {
    return {
      ok: false,
      error: 'pdf_too_many_pages',
      message: 'PDF содержит ' + pages + ' страниц — больше лимита ' + MAX_PDF_PAGES + '.',
    };
  }
  return { ok: true, ...(pages > 0 ? { pages } : {}) };
}

/** Простое преобразование текста/разметки PDF в структуру docx-документа. */
export function pdfTextToDocxInput(rawText: string, sourceFilename: string): CreateDocxInput {
  const title = (sourceFilename || 'document.pdf')
    .replace(/\.pdf$/i, '')
    .trim()
    .slice(0, 200) || 'Документ';
  const sections: CreateDocxInput['sections'] = [];
  let current: CreateDocxInput['sections'][number] = { paragraphs: [], bullets: [] };
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.join(' ').replace(/\s+/g, ' ').trim();
    paragraphLines = [];
    if (text) current.paragraphs!.push(text);
  };
  const flushSection = () => {
    flushParagraph();
    if (
      current.heading !== undefined ||
      (current.paragraphs && current.paragraphs.length > 0) ||
      (current.bullets && current.bullets.length > 0)
    ) {
      sections.push(current);
    }
    current = { paragraphs: [], bullets: [] };
  };

  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const heading = headingMatch[2].trim().slice(0, 200);
      flushSection();
      current = { heading, paragraphs: [], bullets: [] };
      continue;
    }
    const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      flushParagraph();
      current.bullets!.push(bulletMatch[1].trim());
      continue;
    }
    paragraphLines.push(trimmed);
  }
  flushSection();

  if (sections.length === 0) {
    sections.push({ paragraphs: [rawText.trim().slice(0, 5000)] });
  }
  return {
    title,
    filename: 'document.docx',
    sections,
  };
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function remainingBudget(deadlineAt: number | null | undefined, now: () => number): number {
  if (typeof deadlineAt !== 'number') return MAX_PDF_CONVERSION_MS;
  return deadlineAt - now();
}

async function timedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ response: Response; release: () => void }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return { response, release: () => clearTimeout(timer) };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {}
}

interface CloudConvertOutcome {
  ok: boolean;
  bytes?: Uint8Array;
  error?: 'conversion_failed' | 'conversion_timeout';
  message?: string;
}

async function convertWithCloudConvert(opts: {
  bytes: Uint8Array;
  filename: string;
  apiKey: string;
  deadlineAt: number | null | undefined;
  fetchImpl: typeof fetch;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  endpoint?: string;
  pollIntervalMs?: number;
}): Promise<CloudConvertOutcome> {
  const base = (opts.endpoint ?? 'https://api.cloudconvert.com/v2').replace(/\/+$/, '');
  const headers = { Authorization: 'Bearer ' + opts.apiKey };
  const pollIntervalMs = opts.pollIntervalMs ?? 1500;

  try {
    let left = remainingBudget(opts.deadlineAt, opts.now);
    if (left <= 0) return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };

    let timed = await timedFetch(
      opts.fetchImpl,
      base + '/jobs',
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: {
            'import-pdf': { operation: 'import/upload' },
            'convert-docx': {
              operation: 'convert',
              input: 'import-pdf',
              input_format: 'pdf',
              output_format: 'docx',
            },
            'export-docx': { operation: 'export/url', input: 'convert-docx' },
          },
        }),
      },
      Math.min(left, 10_000),
    );
    let jobPayload: Record<string, unknown>;
    try {
      if (!timed.response.ok) {
        const status = timed.response.status;
        await cancelBody(timed.response);
        return { ok: false, error: 'conversion_failed', message: 'CloudConvert вернул HTTP ' + status + '.' };
      }
      jobPayload = (await timed.response.json()) as Record<string, unknown>;
    } finally {
      timed.release();
    }

    const job = (jobPayload?.data ?? null) as Record<string, unknown> | null;
    const jobId = typeof job?.id === 'string' ? job.id : null;
    const tasks = Array.isArray(job?.tasks) ? (job.tasks as Record<string, unknown>[]) : [];
    const importTask = tasks.find(
      (task) => task?.operation === 'import/upload' || task?.name === 'import-pdf',
    );
    const form = (importTask?.result as Record<string, unknown> | undefined)?.form as
      | Record<string, unknown>
      | undefined;
    const formUrl = typeof form?.url === 'string' ? form.url : null;
    const formParameters = (form?.parameters ?? null) as Record<string, unknown> | null;
    if (!jobId || !formUrl || !formParameters || typeof formParameters !== 'object') {
      return { ok: false, error: 'conversion_failed', message: 'CloudConvert не вернул параметры загрузки PDF.' };
    }

    left = remainingBudget(opts.deadlineAt, opts.now);
    if (left <= 0) return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
    const uploadForm = new FormData();
    for (const [key, value] of Object.entries(formParameters)) {
      uploadForm.append(key, String(value));
    }
    uploadForm.append('file', new Blob([opts.bytes], { type: 'application/pdf' }), opts.filename || 'document.pdf');
    timed = await timedFetch(
      opts.fetchImpl,
      formUrl,
      { method: 'POST', body: uploadForm },
      Math.min(left, 15_000),
    );
    try {
      if (!timed.response.ok) {
        const status = timed.response.status;
        await cancelBody(timed.response);
        return { ok: false, error: 'conversion_failed', message: 'CloudConvert upload вернул HTTP ' + status + '.' };
      }
      await cancelBody(timed.response);
    } finally {
      timed.release();
    }

    while (true) {
      left = remainingBudget(opts.deadlineAt, opts.now);
      if (left <= 0) return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
      timed = await timedFetch(
        opts.fetchImpl,
        base + '/jobs/' + encodeURIComponent(jobId) + '?include=tasks',
        { method: 'GET', headers },
        Math.min(left, 5000),
      );
      let pollPayload: Record<string, unknown>;
      try {
        if (!timed.response.ok) {
          const status = timed.response.status;
          await cancelBody(timed.response);
          return { ok: false, error: 'conversion_failed', message: 'CloudConvert вернул HTTP ' + status + '.' };
        }
        pollPayload = (await timed.response.json()) as Record<string, unknown>;
      } finally {
        timed.release();
      }
      const currentJob = (pollPayload?.data ?? null) as Record<string, unknown> | null;
      const status = typeof currentJob?.status === 'string' ? currentJob.status : '';
      if (status === 'error' || status === 'failed') {
        return { ok: false, error: 'conversion_failed', message: 'CloudConvert не смог сконвертировать PDF.' };
      }
      if (status === 'finished') {
        const jobTasks = Array.isArray(currentJob?.tasks) ? (currentJob.tasks as Record<string, unknown>[]) : [];
        const exportTask = jobTasks.find(
          (task) => task?.operation === 'export/url' || task?.name === 'export-docx',
        );
        const result = (exportTask?.result ?? null) as Record<string, unknown> | null;
        const files = Array.isArray(result?.files) ? (result!.files as Record<string, unknown>[]) : [];
        const fileUrl = typeof files[0]?.url === 'string' ? (files[0].url as string) : null;
        if (!fileUrl) {
          return { ok: false, error: 'conversion_failed', message: 'CloudConvert не вернул ссылку на DOCX.' };
        }
        left = remainingBudget(opts.deadlineAt, opts.now);
        if (left <= 0) return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
        timed = await timedFetch(
          opts.fetchImpl,
          fileUrl,
          { method: 'GET' },
          Math.min(left, 15_000),
        );
        try {
          if (!timed.response.ok) {
            const statusCode = timed.response.status;
            await cancelBody(timed.response);
            return { ok: false, error: 'conversion_failed', message: 'Скачивание DOCX вернуло HTTP ' + statusCode + '.' };
          }
          const bytes = new Uint8Array(await timed.response.arrayBuffer());
          if (bytes.length === 0) {
            return { ok: false, error: 'conversion_failed', message: 'CloudConvert вернул пустой DOCX.' };
          }
          if (bytes.length > MAX_DOCX_BYTES) {
            return { ok: false, error: 'conversion_failed', message: 'DOCX больше 10 МБ.' };
          }
          return { ok: true, bytes };
        } finally {
          timed.release();
        }
      }
      left = remainingBudget(opts.deadlineAt, opts.now);
      if (left <= 0) return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
      await opts.wait(Math.min(pollIntervalMs, left));
      if (remainingBudget(opts.deadlineAt, opts.now) <= 0) {
        return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
      }
    }
  } catch (err) {
    if (isAbortError(err)) {
      return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
    }
    return { ok: false, error: 'conversion_failed', message: 'Ошибка сети при обращении к CloudConvert.' };
  }
}

export async function extractPdfTextWithTavily(opts: {
  url: string;
  apiKey: string;
  deadlineAt?: number | null;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<{ ok: true; text: string } | { ok: false; error: 'conversion_failed' | 'conversion_timeout'; message: string }> {
  const left = remainingBudget(opts.deadlineAt, opts.now);
  if (left <= 0) {
    return { ok: false, error: 'conversion_timeout', message: 'Конвертация PDF не уложилась в отведённое время.' };
  }
  const timeoutMs = Math.max(1, Math.min(left, 20_000));
  let timed;
  try {
    timed = await timedFetch(
      opts.fetchImpl,
      'https://api.tavily.com/extract',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + opts.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          urls: [opts.url],
          extract_depth: 'basic',
          format: 'markdown',
        }),
      },
      timeoutMs,
    );
  } catch (err) {
    if (isAbortError(err)) {
      return { ok: false, error: 'conversion_timeout', message: 'Извлечение текста PDF не уложилось в отведённое время.' };
    }
    return { ok: false, error: 'conversion_failed', message: 'Ошибка сети при извлечении текста PDF.' };
  }
  try {
    if (!timed.response.ok) {
      const status = timed.response.status;
      await cancelBody(timed.response);
      return { ok: false, error: 'conversion_failed', message: 'Извлечение текста PDF вернуло HTTP ' + status + '.' };
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await timed.response.json()) as Record<string, unknown>;
    } catch (err) {
      if (isAbortError(err)) {
        return { ok: false, error: 'conversion_timeout', message: 'Извлечение текста PDF не уложилось в отведённое время.' };
      }
      return { ok: false, error: 'conversion_failed', message: 'Некорректный ответ извлечения текста PDF.' };
    }
    const results = Array.isArray(payload?.results) ? (payload.results as Record<string, unknown>[]) : [];
    if (results.length === 0) {
      return { ok: false, error: 'conversion_failed', message: 'Не удалось извлечь текст из PDF.' };
    }
    const first = results[0];
    const raw = typeof first?.raw_content === 'string'
      ? first.raw_content
      : typeof first?.content === 'string'
        ? first.content
        : '';
    return { ok: true, text: raw };
  } finally {
    timed.release();
  }
}

export interface PdfConverterOptions {
  env: Record<string, string | undefined>;
  renderDocx: (input: CreateDocxInput) => Promise<Uint8Array>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  cloudConvertEndpoint?: string;
  cloudConvertPollIntervalMs?: number;
}

export function createPdfToDocxConverter(options: PdfConverterOptions): PdfToDocxConverter {
  const env = options.env ?? {};
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const cloudConvertKey = env.CLOUDCONVERT_API_KEY?.trim() || '';
  const tavilyKey = env.TAVILY_API_KEY?.trim() || '';
  const providerName = (env.PDF_CONVERTER_PROVIDER?.trim() || '').toLowerCase();

  return {
    async convert(input: PdfConversionInput): Promise<PdfConversionResult> {
      const warnings: string[] = [];
      if (!input.bytes || input.bytes.length === 0) {
        return { ok: false, error: 'pdf_corrupt', message: 'PDF пустой.' };
      }
      const useLayout = Boolean(cloudConvertKey) && providerName !== 'text' && providerName !== 'tavily';
      if (useLayout) {
        const layout = await convertWithCloudConvert({
          bytes: input.bytes,
          filename: input.filename,
          apiKey: cloudConvertKey,
          deadlineAt: input.deadlineAt ?? null,
          fetchImpl,
          now,
          wait,
          endpoint: options.cloudConvertEndpoint,
          pollIntervalMs: options.cloudConvertPollIntervalMs,
        });
        if (layout.ok && layout.bytes) {
          return { ok: true, bytes: layout.bytes, mode: 'layout' };
        }
        if (layout.error === 'conversion_timeout' && remainingBudget(input.deadlineAt ?? null, now) <= 800) {
          return {
            ok: false,
            error: 'conversion_timeout',
            message: layout.message ?? 'Конвертация PDF не уложилась в отведённое время.',
          };
        }
        warnings.push('layout conversion unavailable; used text fallback');
      }

      if (remainingBudget(input.deadlineAt ?? null, now) < 500) {
        return {
          ok: false,
          error: 'conversion_timeout',
          message: 'Конвертация PDF не уложилась в отведённое время.',
        };
      }
      if (!tavilyKey) {
        return {
          ok: false,
          error: 'conversion_failed',
          message: 'Текстовая конвертация PDF не настроена.',
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      let signedUrl: string | null = null;
      try {
        signedUrl = await input.createSignedUrl();
      } catch {
        signedUrl = null;
      }
      if (!signedUrl) {
        return {
          ok: false,
          error: 'conversion_failed',
          message: 'Не удалось подготовить PDF для извлечения текста.',
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      const extraction = await extractPdfTextWithTavily({
        url: signedUrl,
        apiKey: tavilyKey,
        deadlineAt: input.deadlineAt ?? null,
        fetchImpl,
        now,
      });
      if (!extraction.ok) {
        return {
          ok: false,
          error: extraction.error,
          message: extraction.message,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      let text = extraction.text;
      if (text.trim().length < MIN_PDF_TEXT_CHARS) {
        return {
          ok: false,
          error: 'needs_ocr',
          message: 'PDF не содержит текстового слоя (похоже на скан); OCR в v1 не поддерживается.',
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      if (text.length > MAX_EXTRACTED_TEXT_CHARS) {
        text = text.slice(0, MAX_EXTRACTED_TEXT_CHARS);
        warnings.push('text truncated to fit size limits');
      }
      let bytes: Uint8Array;
      try {
        bytes = await options.renderDocx(pdfTextToDocxInput(text, input.filename));
      } catch {
        return {
          ok: false,
          error: 'conversion_failed',
          message: 'Не удалось собрать DOCX из текста PDF.',
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      return {
        ok: true,
        bytes,
        mode: 'text',
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
  };
}
