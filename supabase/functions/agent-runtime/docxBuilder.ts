// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/docxBuilder.ts
//
// ONIT-64: чистая сборка документа docx. Библиотека передаётся снаружи:
//   • Edge: docxRenderer.ts импортирует docx с esm.sh@9.21.0;
//   • тесты: тот же код вызывается с npm-пакетом docx@9.21.0.
// Поэтому маппинг вход→Document и рендер проверяются в vitest без esm.sh.

export interface CreateDocxSection {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface CreateDocxInput {
  title: string;
  filename: string;
  sections: CreateDocxSection[];
}

export interface DocxLib {
  Document: any;
  Packer: { toBuffer(doc: any): Promise<Uint8Array | ArrayBuffer | { [Symbol.iterator](): Iterator<number> }> };
  Paragraph: any;
  TextRun: any;
  HeadingLevel: any;
}

export function buildDocxDocument(lib: DocxLib, input: CreateDocxInput): any {
  const { Document, Paragraph, TextRun, HeadingLevel } = lib;
  const children: any[] = [];

  children.push(
    new Paragraph({
      text: input.title,
      heading: HeadingLevel.TITLE,
    }),
  );

  for (const section of input.sections) {
    if (section.heading) {
      children.push(
        new Paragraph({
          text: section.heading,
          heading: HeadingLevel.HEADING_2,
        }),
      );
    }
    for (const paragraph of section.paragraphs ?? []) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: paragraph })],
        }),
      );
    }
    for (const bullet of section.bullets ?? []) {
      children.push(
        new Paragraph({
          text: bullet,
          bullet: { level: 0 },
        }),
      );
    }
  }

  return new Document({
    sections: [{ children }],
  });
}

export async function renderDocxWithLib(
  lib: DocxLib,
  input: CreateDocxInput,
): Promise<Uint8Array> {
  const doc = buildDocxDocument(lib, input);
  const output = await lib.Packer.toBuffer(doc);
  if (output instanceof Uint8Array) return output;
  if (output instanceof ArrayBuffer) return new Uint8Array(output);
  return new Uint8Array(output as ArrayLike<number>);
}
