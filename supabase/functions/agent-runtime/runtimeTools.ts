// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/runtimeTools.ts
//
// ONIT-64/65/66/67 + платформенные медиа-инструменты: сборка runtime-набора.
// generate_image добавляется только при наличии IMAGE_GENERATION_API_KEY;
// convert_pdf_to_docx доступен всегда (layout при CLOUDCONVERT_API_KEY,
// текстовый fallback при TAVILY_API_KEY).

import { renderDocx } from './docxRenderer.ts';
import { renderXlsx } from './xlsxRenderer.ts';
import { renderPdf } from './pdfRenderer.ts';
import { renderPptx } from './pptxRenderer.ts';
import { buildRuntimeToolSet } from './runtimeToolSet.ts';
import type { ToolDefinition } from './toolRegistry.ts';
import type { ImageGenerationProvider } from './imageGeneration.ts';

function readRuntimeEnv(): Record<string, string | undefined> {
  const deno = (globalThis as {
    Deno?: { env?: { get?: (key: string) => string | undefined } };
  }).Deno;
  const get = (key: string): string | undefined => {
    try {
      return deno?.env?.get?.(key) ?? undefined;
    } catch {
      return undefined;
    }
  };
  return {
    TAVILY_API_KEY: get('TAVILY_API_KEY'),
    IMAGE_GENERATION_API_KEY: get('IMAGE_GENERATION_API_KEY'),
    IMAGE_PROVIDER: get('IMAGE_PROVIDER'),
    CLOUDCONVERT_API_KEY: get('CLOUDCONVERT_API_KEY'),
    PDF_CONVERTER_PROVIDER: get('PDF_CONVERTER_PROVIDER'),
  };
}

export interface BuildRuntimeToolsOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  imageProvider?: ImageGenerationProvider | null;
}

export function buildRuntimeTools(options: BuildRuntimeToolsOptions = {}): ToolDefinition[] {
  return buildRuntimeToolSet({
    env: options.env ?? readRuntimeEnv(),
    fetchImpl: options.fetchImpl,
    now: options.now,
    imageProvider: options.imageProvider,
    renderDocx,
    renderXlsx,
    renderPdf,
    renderPptx,
  });
}
