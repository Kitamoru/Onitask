// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pdfRenderer.ts
//
// ONIT-66: Edge-обёртка над pdf-lib + @pdf-lib/fontkit. Шрифт DejaVu Sans
// (OFL, кириллица) лежит в public/fonts приложения и скачивается по HTTPS
// один раз за жизнь изолята (без base64 в коде/бандле). При недоступности
// шрифта бросаем PdfRendererUnavailableError — create_pdf отдаёт печатный HTML.

import * as pdfLibModule from 'https://esm.sh/pdf-lib@1.17.1';
import * as fontkitModule from 'https://esm.sh/@pdf-lib/fontkit@1.1.1';
import {
  PdfRendererUnavailableError,
  renderPdfWithLib,
  type CreatePdfInput,
} from './pdfBuilder.ts';

const DEFAULT_APP_URL = 'https://onitask.vercel.app';
const FONT_PATH = '/fonts/dejavu-sans.ttf';
const FONT_FETCH_TIMEOUT_MS = 10_000;

let cachedFontBytes: Uint8Array | null = null;

function resolveFontUrl(): string {
  const explicit = Deno.env.get('PDF_FONT_URL');
  if (explicit) return explicit;
  const base = (Deno.env.get('APP_URL') ?? DEFAULT_APP_URL).replace(/\/+$/, '');
  return `${base}${FONT_PATH}`;
}

async function loadFontBytes(): Promise<Uint8Array> {
  if (cachedFontBytes) return cachedFontBytes;
  const url = resolveFontUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FONT_FETCH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(url, { signal: controller.signal });
    } catch (err) {
      throw new PdfRendererUnavailableError(
        `Не удалось загрузить шрифт PDF: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!response.ok) {
      throw new PdfRendererUnavailableError(
        `Не удалось загрузить шрифт PDF: HTTP ${response.status}`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 1024) {
      throw new PdfRendererUnavailableError('Шрифт PDF пустой или повреждён.');
    }
    cachedFontBytes = bytes;
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

export async function renderPdf(input: CreatePdfInput): Promise<Uint8Array> {
  const fontBytes = await loadFontBytes();
  const pdfLib = pdfLibModule as never as { PDFDocument: any; rgb: any };
  const fontkitRaw = fontkitModule as never as Record<string, unknown>;
  const fontkit = (fontkitRaw.default ?? fontkitRaw) as unknown;
  return renderPdfWithLib(
    { PDFDocument: pdfLib.PDFDocument, rgb: pdfLib.rgb },
    fontkit,
    fontBytes,
    input,
  );
}
