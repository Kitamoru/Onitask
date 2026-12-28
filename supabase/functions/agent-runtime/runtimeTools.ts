// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/runtimeTools.ts
//
// ONIT-64/65/66/67: сборка runtime-инструментов для цикла. Сюда подключены
// create_docx/xlsx/pdf/pptx; submit_result добавляет сам buildToolDefinitions.

import { createDocxTool } from './docTools.ts';
import { createXlsxTool } from './xlsxTools.ts';
import { createPdfTool } from './pdfTools.ts';
import { createPptxTool } from './pptxTools.ts';
import { renderDocx } from './docxRenderer.ts';
import { renderXlsx } from './xlsxRenderer.ts';
import { renderPdf } from './pdfRenderer.ts';
import { renderPptx } from './pptxRenderer.ts';
import type { ToolDefinition } from './toolRegistry.ts';

export function buildRuntimeTools(): ToolDefinition[] {
  return [
    createDocxTool({ render: renderDocx }),
    createXlsxTool({ render: renderXlsx }),
    createPdfTool({ render: renderPdf }),
    createPptxTool({ render: renderPptx }),
  ];
}
