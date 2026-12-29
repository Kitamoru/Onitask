// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxLayouts.ts
//
// PPTX v3: семантические пресеты, единые метрики слайда и оценщик текста.
// Чистый TS без esm.sh — используется и билдером, и валидатором инструмента.

export const PPTX_SLIDE = { w: 13.333, h: 7.5 };

export const PPTX_LAYOUT_NAMES = [
  'title-content',
  'section',
  'two-column',
  'comparison',
  'kpi',
  'process',
  'table',
  'chart',
  'quote',
  'image-left',
  'image-right',
  'image-full',
  'closing',
] as const;

export type PptxLayoutName = (typeof PPTX_LAYOUT_NAMES)[number];

export const MAX_PPTX_METRICS = 4;
export const MAX_PPTX_STEPS = 5;
export const MAX_PPTX_METRIC_LABEL = 60;
export const MAX_PPTX_METRIC_VALUE = 24;
export const MAX_PPTX_METRIC_HINT = 80;
export const MAX_PPTX_STEP_TITLE = 80;
export const MAX_PPTX_STEP_TEXT = 220;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const PPTX_BOXES = {
  title: { x: 0.65, y: 0.65, w: 12.0, h: 0.75 },
  subtitle: { x: 0.65, y: 1.36, w: 12.0, h: 0.38 },
  coverTitle: { x: 0.75, y: 1.95, w: 9.9, h: 2.0 },
  coverSubtitle: { x: 0.75, y: 4.15, w: 9.0, h: 1.1 },
  sectionTitle: { x: 0.65, y: 2.55, w: 11.8, h: 1.6 },
  sectionSubtitle: { x: 0.65, y: 4.3, w: 11.2, h: 1.0 },
  quoteText: { x: 1.2, y: 1.85, w: 11.0, h: 2.5 },
  quoteAuthor: { x: 1.2, y: 4.55, w: 10.5, h: 0.65 },
  closingTitle: { x: 1.2, y: 2.4, w: 10.93, h: 1.5 },
  closingSubtitle: { x: 1.8, y: 4.1, w: 9.73, h: 1.0 },
  logoCover: { x: 0.75, y: 0.6, w: 1.4, h: 0.55 },
  logoClosing: { x: 5.95, y: 1.15, w: 1.4, h: 0.7 },
};

export interface FitFontOptions {
  texts: string[];
  box: { w: number; h: number };
  candidates: number[];
  bullet?: boolean;
  charFactor?: number;
  lineHeightFactor?: number;
  paraGapIn?: number;
  indentIn?: number;
}

export interface FitFontResult {
  fontSize: number;
  fits: boolean;
  lines: number;
}

function wrappedLines(text: string, widthIn: number, fontSize: number, charFactor: number): number {
  const avgCharIn = Math.max(0.01, (fontSize * charFactor) / 72);
  const charsPerLine = Math.max(1, Math.floor(widthIn / avgCharIn));
  const paragraphs = String(text ?? '').split(/\n+/);
  let lines = 0;
  for (const paragraph of paragraphs) {
    const len = paragraph.length;
    lines += Math.max(1, Math.ceil(len / charsPerLine));
  }
  return lines;
}

/**
 * Подбирает максимальный кегль из candidates, при котором оценка текста
 * помещается в box. PptxGenJS fit:'shrink' не гарантирует сжатие до первого
 * редактирования в PowerPoint, поэтому основной расчёт — наш.
 */
export function fitFontSize(options: FitFontOptions): FitFontResult {
  const candidates = (options.candidates ?? []).filter((n) => Number.isFinite(n) && n > 0);
  const sorted = candidates.length > 0 ? candidates.slice().sort((a, b) => b - a) : [16];
  const texts = Array.isArray(options.texts) ? options.texts : [];
  const charFactor = options.charFactor ?? 0.54;
  const lineHeightFactor = options.lineHeightFactor ?? 1.18;
  const paraGapIn = options.paraGapIn ?? 0.07;
  const indentIn = options.indentIn ?? 0;

  if (texts.length === 0) return { fontSize: sorted[0], fits: true, lines: 0 };

  let last = { fontSize: sorted[sorted.length - 1], fits: false, lines: 0 };
  for (const fontSize of sorted) {
    const lineH = (fontSize * lineHeightFactor) / 72;
    let totalLines = 0;
    let totalHeight = 0;
    for (const text of texts) {
      const width = Math.max(0.2, options.box.w - indentIn);
      const lines = wrappedLines(text, width, fontSize, charFactor);
      totalLines += lines;
      totalHeight += lines * lineH;
    }
    if (options.bullet && texts.length > 1) {
      totalHeight += (texts.length - 1) * paraGapIn;
    }
    const fits = totalHeight <= options.box.h + 0.001;
    last = { fontSize, fits, lines: totalLines };
    if (fits) return { fontSize, fits: true, lines: totalLines };
  }
  return last;
}

export function estimateLines(text: string, box: { w: number }, fontSize: number, charFactor = 0.54): number {
  return wrappedLines(String(text ?? ''), Math.max(0.2, box.w), fontSize, charFactor);
}

function readBase64(dataUri: string): Uint8Array | null {
  const comma = dataUri.indexOf(',');
  if (comma < 0) return null;
  const meta = dataUri.slice(0, comma);
  const payload = dataUri.slice(comma + 1);
  if (!/;base64/i.test(meta)) return null;
  try {
    const binary = atob(payload.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function readDataUriDimensions(dataUri: string): { w: number; h: number } | null {
  if (typeof dataUri !== 'string' || !dataUri.startsWith('data:')) return null;
  const bytes = readBase64(dataUri);
  if (!bytes || bytes.length < 10) return null;
  try {
    if (
      bytes.length >= 24 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { w: view.getUint32(16), h: view.getUint32(20) };
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = bytes[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
        if (length < 2) return null;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof) {
          const h = (bytes[offset + 5] << 8) | bytes[offset + 6];
          const w = (bytes[offset + 7] << 8) | bytes[offset + 8];
          if (w > 0 && h > 0) return { w, h };
          return null;
        }
        offset += 2 + length;
      }
      return null;
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      const w = bytes[6] | (bytes[7] << 8);
      const h = bytes[8] | (bytes[9] << 8);
      if (w > 0 && h > 0) return { w, h };
    }
  } catch {}
  return null;
}

export function fitContainBox(box: Box, dims: { w: number; h: number } | null): Box {
  if (!dims || dims.w <= 0 || dims.h <= 0) return { ...box };
  const scale = Math.min(box.w / dims.w, box.h / dims.h);
  const w = dims.w * scale;
  const h = dims.h * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

export function contentArea(top: number): Box {
  return { x: 0.65, y: top, w: 12.03, h: Math.max(1.2, 6.9 - top) };
}
