// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxBuilder.ts
//
// ONIT-67: чистая сборка презентации pptx. Конструктор библиотеки передаётся
// снаружи: Edge — pptxgenjs@4.0.1 с esm.sh, тесты — npm-пакет той же версии.

export interface CreatePptxSlide {
  heading?: string;
  bullets?: string[];
}

export interface CreatePptxInput {
  title: string;
  filename: string;
  slides: CreatePptxSlide[];
}

export interface PptxLib {
  new (): any;
}

export function buildPptxPresentation(lib: PptxLib, input: CreatePptxInput): any {
  const pptx = new lib();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = input.title;
  pptx.author = 'Onitask';
  pptx.subject = input.title;

  const cover = pptx.addSlide();
  cover.addText(input.title, {
    x: 0.5,
    y: 2.4,
    w: 12.33,
    h: 1.6,
    fontSize: 34,
    bold: true,
    align: 'center',
    valign: 'middle',
    color: '1F2937',
  });

  for (const slideDef of input.slides) {
    const slide = pptx.addSlide();
    let y = 0.4;
    if (slideDef.heading) {
      slide.addText(slideDef.heading, {
        x: 0.5,
        y: 0.35,
        w: 12.33,
        h: 0.9,
        fontSize: 26,
        bold: true,
        color: '1F2937',
      });
      y = 1.35;
    }
    if (slideDef.bullets && slideDef.bullets.length > 0) {
      slide.addText(
        slideDef.bullets.map((text) => ({ text, options: { bullet: true, breakLine: true } })),
        {
          x: 0.7,
          y,
          w: 11.9,
          h: Math.max(1.5, 6.2 - (y - 0.4)),
          fontSize: 16,
          color: '374151',
          valign: 'top',
          paraSpaceAfter: 6,
        },
      );
    }
  }

  return pptx;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

export async function renderPptxWithLib(
  lib: PptxLib,
  input: CreatePptxInput,
): Promise<Uint8Array> {
  const pptx = buildPptxPresentation(lib, input);
  const output = await pptx.write({ outputType: 'arraybuffer' });
  return toBytes(output);
}
