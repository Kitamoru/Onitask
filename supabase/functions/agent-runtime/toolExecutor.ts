// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/toolExecutor.ts
//
// ONIT-62: выполнение нетерминальных инструментов цикла.
//  • квота check_and_decrement_quota (INV-07) и минутный лимит для runtime-write;
//  • события вызова в agent_events (ONIT-70): только имя и краткая сводка
//    аргументов, без содержимого файлов/байтов;
//  • ошибки инструмента возвращаются как tool-результат, а не роняют прогон.

import {
  RUNTIME_RATE_LIMITED_TOOL_NAMES,
  formatToolError,
  type ToolContext,
  type ToolDefinition,
  type ToolExecutionResult,
} from './toolRegistry.ts';

export const DEFAULT_MAX_TOOL_CALLS_PER_MINUTE = 50;
const RATE_WINDOW_MS = 60_000;
const MAX_EVENT_SUMMARY = 300;

export interface ToolExecutorDeps {
  now?: () => number;
  maxPerMinute?: number;
  checkQuota?: (ctx: ToolContext, kind: 'work' | 'board') => Promise<ToolExecutionResult | null>;
  checkRateLimit?: (ctx: ToolContext) => Promise<ToolExecutionResult | null>;
  logToolCall?: (
    ctx: ToolContext,
    tool: string,
    meta: { round: number; ok: boolean; summary: string; error?: string; issues?: string },
  ) => Promise<void>;
}

function asErrorResult(error: string, message: string, extra: Record<string, unknown> = {}): ToolExecutionResult {
  return { ok: false, error, message, ...extra };
}

/** Краткая сводка аргументов для журнала: без содержимого и base64. */
export function summarizeToolArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  const sensitive = new Set(['content', 'content_text', 'content_base64', 'data', 'bytes', 'body']);
  for (const [key, value] of Object.entries(args ?? {})) {
    if (sensitive.has(key)) {
      if (typeof value === 'string') parts.push(`${key}:<${value.length} симв.>`);
      continue;
    }
    if (typeof value === 'string') {
      parts.push(`${key}:${value.length > 80 ? `<${value.length} симв.>` : value}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}:${value}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}:[${value.length}]`);
    } else if (value && typeof value === 'object') {
      parts.push(`${key}:{…}`);
    }
  }
  return parts.join(', ').slice(0, MAX_EVENT_SUMMARY);
}

async function defaultCheckQuota(
  ctx: ToolContext,
  kind: 'work' | 'board',
): Promise<ToolExecutionResult | null> {
  const { data, error } = await ctx.supabase.rpc('check_and_decrement_quota', {
    p_workspace_id: ctx.workspaceId,
    p_agent_name: ctx.agentName,
    p_cost: 1,
    p_kind: kind,
  });
  if (error) {
    return asErrorResult('quota_check_failed', error.message || 'Не удалось проверить квоту.');
  }
  const snapshot = (data ?? {}) as Record<string, unknown>;
  if (snapshot.success === false) {
    return asErrorResult('quota_exceeded', 'Дневная квота агента исчерпана.', {
      kind: snapshot.kind ?? kind,
      remaining: snapshot.remaining ?? 0,
      max: snapshot.max ?? null,
      resets_at: snapshot.resets_at ?? null,
    });
  }
  return null;
}

async function defaultCheckRateLimit(
  ctx: ToolContext,
  opts: { now: () => number; maxPerMinute: number },
): Promise<ToolExecutionResult | null> {
  try {
    const now = opts.now();
    const maxPerMinute = opts.maxPerMinute;
    const since = new Date(now - RATE_WINDOW_MS).toISOString();
    const { count, error } = await ctx.supabase
      .from('agent_events')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', ctx.workspaceId)
      .eq('agent_name', ctx.agentName)
      .in('tool', [...RUNTIME_RATE_LIMITED_TOOL_NAMES])
      .gte('created_at', since);
    if (error) {
      // Fail-open, как checkAgentRequestRateLimit: сбой счётчика не должен
      // блокировать живые вызовы; квота всё равно проверяется отдельно.
      console.error('[agent-runtime] tool rate limit count error:', error.message);
      return null;
    }
    if ((count ?? 0) >= maxPerMinute) {
      return asErrorResult(
        'rate_limited',
        `Превышен лимит вызовов инструментов (${maxPerMinute}/мин). Повторите позже.`,
        { retry_after_seconds: Math.ceil(RATE_WINDOW_MS / 1000), max_per_minute: maxPerMinute },
      );
    }
    return null;
  } catch (err) {
    console.error('[agent-runtime] tool rate limit check failed:', err);
    return null;
  }
}

async function defaultLogToolCall(
  ctx: ToolContext,
  tool: string,
  meta: { round: number; ok: boolean; summary: string; error?: string; issues?: string },
): Promise<void> {
  const { error } = await ctx.supabase.from('agent_events').insert({
    workspace_id: ctx.workspaceId,
    task_id: ctx.taskId,
    agent_name: ctx.agentName,
    tool,
    metadata: {
      run_id: ctx.runId,
      execution_id: ctx.executionId,
      round: meta.round,
      ok: meta.ok,
      arguments_summary: meta.summary,
      ...(meta.error ? { error: meta.error.slice(0, 120) } : {}),
      ...(meta.issues ? { issues: meta.issues.slice(0, 600) } : {}),
    },
  });
  if (error) {
    console.error(`[agent-runtime] agent_events insert failed: tool=${tool} error=${error.message}`);
  }
}

export async function executeToolCall(
  tool: ToolDefinition,
  ctx: ToolContext,
  args: Record<string, unknown>,
  meta: { round: number },
  deps: ToolExecutorDeps = {},
): Promise<ToolExecutionResult> {
  const summary = summarizeToolArgs(args);
  const log = deps.logToolCall ?? defaultLogToolCall;

  if (!tool || typeof tool.execute !== 'function') {
    return asErrorResult('unsupported_tool', `Инструмент ${tool?.name ?? '—'} недоступен.`);
  }
  if (tool.terminal) {
    return asErrorResult('terminal_tool_not_executable', 'Терминальный инструмент обрабатывается циклом.');
  }

  const governance = tool.governance ?? 'runtime';
  const quotaKind = tool.quotaKind ?? 'none';
  if (governance !== 'domain' && quotaKind !== 'none') {
    const guard = deps.checkQuota ?? defaultCheckQuota;
    const denied = await guard(ctx, quotaKind);
    if (denied) {
      await log(ctx, tool.name, {
        round: meta.round,
        ok: false,
        summary,
        error: String(denied.error ?? 'quota_denied'),
      });
      return denied;
    }
  }

  if (governance !== 'domain') {
    const now = deps.now ?? (() => Date.now());
    const maxPerMinute = deps.maxPerMinute ?? DEFAULT_MAX_TOOL_CALLS_PER_MINUTE;
    const rateGuard =
      deps.checkRateLimit ??
      ((current: ToolContext) => defaultCheckRateLimit(current, { now, maxPerMinute }));
    const limited = await rateGuard(ctx);
    if (limited) {
      await log(ctx, tool.name, {
        round: meta.round,
        ok: false,
        summary,
        error: String(limited.error ?? 'rate_limited'),
      });
      return limited;
    }
  }

  try {
    const result = await tool.execute(ctx, args ?? {});
    const normalized: ToolExecutionResult =
      result && typeof result === 'object'
        ? { ok: result.ok !== false, ...result }
        : asErrorResult('tool_failed', 'Инструмент вернул пустой результат.');
    let issueSummary: string | undefined;
    if (normalized.ok === false && Array.isArray(normalized.issues)) {
      issueSummary = normalized.issues
        .slice(0, 3)
        .map((item) => String(item?.path ?? '') + ': ' + String(item?.message ?? ''))
        .join(' | ')
        .slice(0, 600);
    }
    await log(ctx, tool.name, {
      round: meta.round,
      ok: normalized.ok !== false,
      summary,
      ...(normalized.ok === false ? { error: formatToolError(normalized) } : {}),
      ...(issueSummary ? { issues: issueSummary } : {}),
    });
    return normalized;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await log(ctx, tool.name, {
      round: meta.round,
      ok: false,
      summary,
      error: message,
    });
    return asErrorResult('tool_failed', message);
  }
}
