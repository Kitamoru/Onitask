// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/runtimeTools.ts
//
// ONIT-64: сборка runtime-инструментов для цикла. Сюда подключаются
// create_docx/xlsx/pdf/pptx (64–67); submit_result добавляет сам buildToolDefinitions.

import { createDocxTool } from './docTools.ts';
import { renderDocx } from './docxRenderer.ts';
import type { ToolDefinition } from './toolRegistry.ts';

export function buildRuntimeTools(): ToolDefinition[] {
  return [createDocxTool({ render: renderDocx })];
}
