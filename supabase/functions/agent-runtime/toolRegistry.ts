// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/toolRegistry.ts
//
// ONIT-62: реестр инструментов для цикла hosted-агента.
// В 61–62 зарегистрирован submit_result; create_docx/xlsx/pdf/pptx (64–67)
// подключаются через extraTools без правок ядра цикла.

import {
  SUBMIT_RESULT_DESCRIPTION,
  SUBMIT_RESULT_PARAMETERS,
  SUBMIT_RESULT_TOOL_NAME,
} from './submitResult.ts';

export type ToolQuotaKind = 'work' | 'board' | 'none';

export interface ToolContext {
  supabase: any;
  workspaceId: string;
  taskId: string;
  executionId: string;
  runId: string;
  agentName: string;
  baseUrl: string;
  apiKey: string;
  uploadedBy?: string | null;
  /** Абсолютный дедлайн прогона (ms epoch): инструмент не должен работать дольше. */
  deadlineAt?: number;
}

export interface ToolExecutionResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  message?: string;
  issues?: Array<{ path: string; message: string }>;
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  terminal?: boolean;
  /** 'domain' — инструмент сам проверяет квоту/лимит (lib/domain/agent). */
  governance?: 'runtime' | 'domain';
  quotaKind?: ToolQuotaKind;
  execute?: (ctx: ToolContext, args: Record<string, unknown>) => Promise<ToolExecutionResult>;
}

/** Имена документных runtime-инструментов (64–67) — для CHECK/квоты/лимита. */
export const RUNTIME_ARTIFACT_TOOL_NAMES = [
  'create_docx',
  'create_xlsx',
  'create_pdf',
  'create_pptx',
] as const;

/** Имена веб-инструментов hosted-рантайма (внешние запросы). */
export const RUNTIME_WEB_TOOL_NAMES = ['web_search', 'web_fetch'] as const;

/** Тяжёлые платформенные инструменты (платные/долгие внешние вызовы). */
export const RUNTIME_MEDIA_TOOL_NAMES = ['generate_image', 'convert_pdf_to_docx'] as const;

/** Все инструменты, учитываемые минутным лимитом toolExecutor. */
export const RUNTIME_RATE_LIMITED_TOOL_NAMES = [
  ...RUNTIME_ARTIFACT_TOOL_NAMES,
  ...RUNTIME_WEB_TOOL_NAMES,
  ...RUNTIME_MEDIA_TOOL_NAMES,
] as const;

export const SUBMIT_RESULT_TOOL: ToolDefinition = {
  name: SUBMIT_RESULT_TOOL_NAME,
  description: SUBMIT_RESULT_DESCRIPTION,
  parameters: SUBMIT_RESULT_PARAMETERS,
  terminal: true,
  governance: 'runtime',
  quotaKind: 'none',
};

export function buildToolDefinitions(extraTools: ToolDefinition[] = []): ToolDefinition[] {
  const seen = new Set<string>([SUBMIT_RESULT_TOOL_NAME]);
  const extra = extraTools.filter((tool) => {
    if (!tool || !tool.name || seen.has(tool.name)) return false;
    seen.add(tool.name);
    return true;
  });
  return [SUBMIT_RESULT_TOOL, ...extra];
}

export function toOpenAiTools(tools: ToolDefinition[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function buildToolPromptSummaries(tools: ToolDefinition[]) {
  return tools.map((tool) => ({ name: tool.name, description: tool.description }));
}

/** Человекочитаемая ошибка инструмента для логов и lastToolError: код + HTTP-статус. */
export function formatToolError(result: {
  error?: unknown;
  message?: unknown;
  status?: unknown;
}): string {
  const code = String(result.error ?? result.message ?? 'tool_failed');
  const status = typeof result.status === 'number' ? ` (HTTP ${result.status})` : '';
  return code + status;
}
