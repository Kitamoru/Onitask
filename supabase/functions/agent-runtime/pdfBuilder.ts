// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pdfBuilder.ts
//
// ONIT-66: чистая сборка PDF и печатного HTML. Библиотеки передаются снаружи:
//   • Edge: pdfRenderer.ts импортирует pdf-lib@1.17.1 и @pdf-lib/fontkit@1.1.1;
//   • тесты: тот же код вызывается с npm-пакетами и TTF из public/fonts.
//
// Кириллица: встроенные шрифты pdf-lib её не кодируют, поэтому используется
// TTF (DejaVu Sans, OFL) через fontkit + embedFont({ subset: true }).
// Символы, которых нет в шрифте (например, emoji), заменяются на «?», чтобы
// drawText не падал на середине документа.

export interface CreatePdfSection {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface CreatePdfInput {
  title: string;
  filename: string;
  sections: CreatePdfSection[];
}

export interface PdfLib {
  PDFDocument: any;
  rgb: (r: number, g: number, b: number) => unknown;
}

export class PdfRendererUnavailableError extends Error {
  code = 'pdf_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'PdfRendererUnavailableError';
  }
}

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 50;
const BOTTOM_MARGIN = 50;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const BODY_SIZE = 11;
const BODY_LINE_HEIGHT = 16;
const HEADING_SIZE = 14;
const HEADING_LINE_HEIGHT = 20;
const TITLE_SIZE = 20;
const TITLE_LINE_HEIGHT = 27;

function wrapLines(
  text: string,
  font: any,
  size: number,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current) {
        lines.push(current);
        current = '';
      }
      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        current = word;
        continue;
      }
      let chunk = '';
      for (const ch of Array.from(word)) {
        const next = chunk + ch;
        if (chunk && font.widthOfTextAtSize(next, size) > maxWidth) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = next;
        }
      }
      current = chunk;
    }
    if (current) lines.push(current);
  }
  return lines.length > 0 ? lines : [''];
}

export async function renderPdfWithLib(
  pdfLib: PdfLib,
  fontkit: unknown,
  fontBytes: Uint8Array | ArrayBuffer | ArrayLike<number>,
  input: CreatePdfInput,
): Promise<Uint8Array> {
  const { PDFDocument, rgb } = pdfLib;
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit as never);
  const bytes =
    fontBytes instanceof Uint8Array
      ? fontBytes
      : fontBytes instanceof ArrayBuffer
        ? new Uint8Array(fontBytes)
        : new Uint8Array(fontBytes as ArrayLike<number>);
  const font = await doc.embedFont(bytes, { subset: true });

  let supported: Set<number> | null = null;
  if (typeof font.getCharacterSet === 'function') {
    supported = new Set<number>(font.getCharacterSet());
  }
  const sanitize = (value: string): string => {
    const normalized = String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ');
    if (!supported) return normalized;
    return Array.from(normalized)
      .map((ch) => {
        if (ch === '\n') return ch;
        const cp = ch.codePointAt(0);
        return cp !== undefined && supported!.has(cp) ? ch : '?';
      })
      .join('');
  };

  let page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;

  const newPage = () => {
    page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    y = PAGE_HEIGHT - MARGIN;
  };
  const ensureSpace = (height: number) => {
    if (y - height < BOTTOM_MARGIN) newPage();
  };
  const drawText = (
    text: string,
    x: number,
    size: number,
    color: unknown = rgb(0.12, 0.12, 0.12),
  ) => {
    if (!text) return;
    page.drawText(text, { x, y, size, font, color });
  };
  const drawWrapped = (
    text: string,
    options: {
      x?: number;
      size?: number;
      lineHeight?: number;
      maxWidth?: number;
      color?: unknown;
      firstLinePrefix?: string;
      prefixX?: number;
      continuationIndent?: number;
    } = {},
  ) => {
    const size = options.size ?? BODY_SIZE;
    const lineHeight = options.lineHeight ?? BODY_LINE_HEIGHT;
    const maxWidth = options.maxWidth ?? CONTENT_WIDTH;
    const x = options.x ?? MARGIN;
    const lines = wrapLines(sanitize(text), font, size, maxWidth);
    lines.forEach((line, index) => {
      ensureSpace(lineHeight);
      if (index === 0 && options.firstLinePrefix) {
        drawText(options.firstLinePrefix, options.prefixX ?? x, size, options.color);
      }
      const lineX = index === 0 ? x : x + (options.continuationIndent ?? 0);
      drawText(line, lineX, size, options.color);
      y -= lineHeight;
    });
  };

  drawWrapped(input.title, {
    size: TITLE_SIZE,
    lineHeight: TITLE_LINE_HEIGHT,
    color: rgb(0.08, 0.12, 0.2),
  });
  y -= 10;

  for (const section of input.sections) {
    if (section.heading) {
      ensureSpace(HEADING_LINE_HEIGHT + 12);
      y -= 4;
      drawWrapped(section.heading, {
        size: HEADING_SIZE,
        lineHeight: HEADING_LINE_HEIGHT,
        color: rgb(0.08, 0.12, 0.2),
      });
      y -= 4;
    }
    for (const paragraph of section.paragraphs ?? []) {
      drawWrapped(paragraph, {});
      y -= 5;
    }
    for (const bullet of section.bullets ?? []) {
      drawWrapped(bullet, {
        firstLinePrefix: '•',
        prefixX: MARGIN,
        x: MARGIN + 14,
        continuationIndent: 0,
        maxWidth: CONTENT_WIDTH - 14,
      });
      y -= 2;
    }
    y -= 4;
  }

  // useObjectStreams: false — словарь шрифта и /ToUnicode видны в файле
  // без распаковки ObjStm; совместимость с простыми PDF-ридерами шире.
  const saved = await doc.save({ useObjectStreams: false });
  return saved instanceof Uint8Array ? saved : new Uint8Array(saved);
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Fallback, если TTF/PDF-рендерер недоступен: печатный HTML из того же
 * структурированного входа. Все данные экранируются — сырого HTML модели нет.
 */
export function renderPrintableHtml(input: CreatePdfInput): Uint8Array {
  const sections = input.sections
    .map((section) => {
      const parts: string[] = [];
      if (section.heading) parts.push(`<h2>${escapeHtml(section.heading)}</h2>`);
      for (const paragraph of section.paragraphs ?? []) {
        parts.push(`<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`);
      }
      if (section.bullets && section.bullets.length > 0) {
        parts.push(
          `<ul>${section.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`,
        );
      }
      return parts.join('\n');
    })
    .join('\n');
  const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>${escapeHtml(input.title)}</title>
<style>
  body { font-family: "DejaVu Sans", Arial, sans-serif; color: #1f2937; line-height: 1.45; margin: 32px; }
  h1 { font-size: 24px; margin: 0 0 20px; }
  h2 { font-size: 17px; margin: 22px 0 8px; }
  p { margin: 0 0 10px; }
  ul { margin: 0 0 12px; padding-left: 22px; }
  li { margin-bottom: 4px; }
  @media print {
    body { margin: 0; }
    @page { margin: 18mm; }
  }
</style>
</head>
<body>
<h1>${escapeHtml(input.title)}</h1>
${sections}
</body>
</html>
`;
  return new TextEncoder().encode(html);
}
