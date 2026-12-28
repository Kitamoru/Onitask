// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/toolsProbe.ts
//
// ONIT-69: определение поддержки function calling коннектором.
// supported   — провайдер вернул tool_calls (включая submit_result);
// unsupported — провайдер отклонил tools (400/422) на первом раунде;
// unknown     — сеть/5xx/таймаут/модель проигнорировала инструменты.

export type ToolsProbe = 'supported' | 'unsupported' | 'unknown';

/**
 * Возвращает новое значение agent_connectors.supports_tools по результату
 * наблюдения. unknown ничего не меняет (null остаётся null — перепроверим
 * на следующем прогоне).
 */
export function nextSupportsTools(
  current: boolean | null | undefined,
  probe: ToolsProbe,
): boolean | null {
  if (probe === 'supported') return true;
  if (probe === 'unsupported') return false;
  return current ?? null;
}
