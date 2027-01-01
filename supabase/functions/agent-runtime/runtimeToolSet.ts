// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/runtimeToolSet.ts
//
// Сборка runtime-инструментов без импортов esm.sh: рендереры инжектируются.
// runtimeTools.ts подставляет реальные Deno-рендереры, тесты — заглушки и env.

import type { ToolDefinition } from './toolRegistry.ts';
import type { BuildPptxInput } from './pptxBuilder.ts';
import type { CreateDocxInput } from './docxBuilder.ts';
import type { CreateXlsxInput } from './xlsxBuilder.ts';
import type { CreatePdfInput } from './pdfBuilder.ts';
import { createDocxTool } from './docTools.ts';
import { createXlsxTool } from './xlsxTools.ts';
import { createPdfTool } from './pdfTools.ts';
import { createPptxTool } from './pptxTools.ts';
import { createWebFetchTool, createWebSearchTool } from './webTools.ts';
import type { PinnedFetchImpl } from './webTools.ts';
import { createDenoPinnedFetch } from '../_shared/pinnedHttpFetch.ts';
import { createGenerateImageTool } from './imageTools.ts';
import {
  resolveImageProviderFromEnv,
  type ImageGenerationProvider,
} from './imageGeneration.ts';
import { createPdfToDocxConverter, type PdfToDocxConverter } from './pdfConversion.ts';
import { createPdfToDocxTool } from './pdfToDocxTool.ts';

export interface RuntimeToolSetDeps {
  env: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** P1-5: pinned fetch для web_fetch/pptx; по умолчанию Deno TCP/TLS-клиент. */
  fetchPinnedImpl?: PinnedFetchImpl;
  now?: () => number;
  renderDocx: (input: CreateDocxInput) => Promise<Uint8Array>;
  renderXlsx: (input: CreateXlsxInput) => Promise<Uint8Array>;
  renderPdf: (input: CreatePdfInput) => Promise<Uint8Array>;
  renderPptx: (input: BuildPptxInput) => Promise<Uint8Array>;
  /** undefined — определить по env; null — принудительно отключить. */
  imageProvider?: ImageGenerationProvider | null;
  converter?: PdfToDocxConverter;
}

export function buildRuntimeToolSet(deps: RuntimeToolSetDeps): ToolDefinition[] {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fetchPinnedImpl = deps.fetchPinnedImpl ?? createDenoPinnedFetch();
  const now = deps.now ?? (() => Date.now());
  const imageProvider =
    deps.imageProvider !== undefined
      ? deps.imageProvider
      : resolveImageProviderFromEnv(deps.env, fetchImpl);
  const converter =
    deps.converter ??
    createPdfToDocxConverter({
      env: deps.env,
      renderDocx: deps.renderDocx,
      fetchImpl,
      now,
    });

  const tools: ToolDefinition[] = [
    createDocxTool({ render: deps.renderDocx }),
    createXlsxTool({ render: deps.renderXlsx }),
    createPdfTool({ render: deps.renderPdf }),
    createPptxTool({ render: deps.renderPptx, fetchPinnedImpl, now }),
    createWebSearchTool(),
    createWebFetchTool({ fetchPinnedImpl }),
    createPdfToDocxTool({ convert: converter, now }),
  ];
  if (imageProvider) {
    tools.push(createGenerateImageTool({ provider: imageProvider, now }));
  }
  return tools;
}
