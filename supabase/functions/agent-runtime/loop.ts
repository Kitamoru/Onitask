// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/loop.ts
//
// ONIT-62: цикл инструментов hosted-агента.
//   запрос с tools → tool_calls → выполнение → role=tool → повтор → submit_result.
// Бюджеты: MAX_ROUNDS=10, таймаут раунда 60 с (один повтор при таймауте), общий min(runTimeoutMs, 120 с).
// Fallback: если провайдер отклонил tools — legacy JSON-путь (runAgent);
// если модель вернула legacy JSON без tool_calls — принимаем его; если просто
// текст — bad_response.

import {
  buildToolLoopMessages,
  chatCompletionRound,
  extractJson,
  normalizeResult,
  runAgent,
  stripProviderMarkers,
  wrapUntrusted,
  type AgentRunResult,
  type LoopDiagnostics,
  type ProviderFailure,
  type ProviderOutcome,
  type ProviderRoundOutcome,
  type ProviderUsage,
  type RunRequest,
} from './provider.ts';
import {
  SUBMIT_RESULT_TOOL_NAME,
  validateSubmitResult,
  type SubmitResultIssue,
} from './submitResult.ts';
import {
  buildToolDefinitions,
  buildToolPromptSummaries,
  formatToolError,
  toOpenAiTools,
  RUNTIME_WEB_TOOL_NAMES,
  type ToolContext,
  type ToolDefinition,
} from './toolRegistry.ts';
import { executeToolCall, type ToolExecutorDeps } from './toolExecutor.ts';
import { resolveGeneratedAttachments } from './persistAttachments.ts';
import { normalizeCheckpointPolicy } from './checkpointPolicy.ts';

export const MAX_ROUNDS = 10;
export const ROUND_TIMEOUT_MS = 60_000;
export const MAX_TOTAL_TIMEOUT_MS = 120_000;
/** Минимальный остаток бюджета, при котором есть смысл повторить раунд после таймаута. */
export const MIN_TIMEOUT_RETRY_BUDGET_MS = 15_000;
/** ONIT-63: жёсткий бюджет токенов прогона (ориентир техплана 1.5.2). */
export const MAX_TOTAL_TOKENS = 100_000;
/** После стольких ошибок web_fetch за прогон напоминаем агенту прекратить перебор URL. */
export const WEB_FETCH_FAILURE_WARN_THRESHOLD = 3;
/** После стольких веб-вызовов за прогон веб-инструменты отключаются до submit_result. */
export const MAX_WEB_TOOL_CALLS_PER_RUN = 6;
/** Не более двух генераций изображений за прогон. */
export const MAX_IMAGE_TOOL_CALLS_PER_RUN = 2;
/** Не более двух конвертаций PDF→DOCX за прогон. */
export const MAX_PDF_CONVERSION_CALLS_PER_RUN = 2;
const MAX_TOOL_RESULT_CHARS = 20_000;

type ToolsProbe = 'supported' | 'unsupported' | 'unknown';

export function formatGroupedNumber(value: number): string {
  return String(Math.max(0, Math.round(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

export function buildMeterLine(params: {
  roundsLeft: number;
  maxRounds: number;
  timeLeftSec: number;
  tokensUsed: number;
  maxTokens?: number;
}): string {
  const maxTokens = params.maxTokens ?? MAX_TOTAL_TOKENS;
  return (
    `[meter] раундов осталось: ${params.roundsLeft} из ${params.maxRounds} · ` +
    `времени: ${Math.max(0, params.timeLeftSec)} с · ` +
    `токенов: ${formatGroupedNumber(params.tokensUsed)} из ${formatGroupedNumber(maxTokens)}`
  );
}

function usageTokens(usage: ProviderUsage): number {
  if (typeof usage.total_tokens === 'number') return usage.total_tokens;
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
  const completion = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
  return prompt + completion;
}

export interface LoopDeps {
  chatRound?: typeof chatCompletionRound;
  runLegacy?: (
    request: RunRequest,
    options: { timeoutMs: number },
  ) => Promise<ProviderOutcome | ProviderFailure>;
  executeTool?: typeof executeToolCall;
  toolExecutorDeps?: ToolExecutorDeps;
  resolveAttachmentIds?: (
    context: ToolContext,
    ids: string[],
  ) => Promise<{ manifest: unknown[]; missing: string[] }>;
  now?: () => number;
}

export interface RunToolLoopOptions {
  timeoutMs: number;
  /** ONIT-71: политика контрольных точек коннектора (сырая или нормализованная). */
  checkpointPolicy?: unknown;
  /** Дополнительные инструменты (64–67/тесты); submit_result добавляется всегда. */
  tools?: ToolDefinition[];
  /** ONIT-86: проверка отмены человеком (task_executions.status='cancelled'). */
  isCancelled?: () => Promise<boolean>;
  deps?: LoopDeps;
  maxRounds?: number;
  perCallTimeoutMs?: number;
  maxTotalTimeoutMs?: number;
}

function emptyUsage(): ProviderUsage {
  return { model: null, prompt_tokens: null, completion_tokens: null, total_tokens: null };
}

function sumNullable(a: number | null, b: number | null): number | null {
  if (typeof a === 'number' && typeof b === 'number') return a + b;
  if (typeof b === 'number') return b;
  if (typeof a === 'number') return a;
  return null;
}

function addUsage(total: ProviderUsage, next: ProviderUsage | null | undefined): ProviderUsage {
  if (!next) return total;
  return {
    model: next.model ?? total.model ?? null,
    prompt_tokens: sumNullable(total.prompt_tokens, next.prompt_tokens),
    completion_tokens: sumNullable(total.completion_tokens, next.completion_tokens),
    total_tokens: sumNullable(total.total_tokens, next.total_tokens),
  };
}

function hasUsage(usage: ProviderUsage): boolean {
  return (
    typeof usage.prompt_tokens === 'number' ||
    typeof usage.completion_tokens === 'number' ||
    typeof usage.total_tokens === 'number'
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseToolArguments(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const text = stripProviderMarkers(typeof raw === 'string' ? raw : '').trim() || '{}';
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'Аргументы инструмента должны быть JSON-объектом.' };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: 'Аргументы инструмента не являются валидным JSON.' };
  }
}

function assistantMessage(round: ProviderRoundOutcome): Record<string, unknown> {
  return {
    role: 'assistant',
    content: round.content || null,
    tool_calls: round.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.argumentsRaw },
    })),
  };
}

function clipToolResult(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return JSON.stringify({
    truncated: true,
    preview: text.slice(0, MAX_TOOL_RESULT_CHARS - 120),
  });
}

function toolMessage(toolCallId: string, payload: unknown): Record<string, unknown> {
  const json = clipToolResult(JSON.stringify(payload));
  return {
    role: 'tool',
    tool_call_id: toolCallId,
    content: wrapUntrusted('tool_result', json),
  };
}

function parseLegacyResultContent(content: string): AgentRunResult | null {
  const cleaned = stripProviderMarkers(content ?? '').trim();
  if (!cleaned) return null;
  const parsed = extractJson(cleaned);
  return normalizeResult(parsed);
}

function makeBudgetEscalation(params: {
  reason: 'max_rounds' | 'time_exhausted' | 'token_budget_exhausted';
  rounds: number;
  elapsedMs: number;
  usageByRound: ProviderUsage[];
  usageTotal: ProviderUsage;
  toolsCalled: string[];
  lastToolError: string | null;
  lastAssistantText: string;
  providerRunId: string | null;
  lastRawPreview: string;
  lastObservedKeys: string[];
  meterLast?: string | null;
  toolsProbe?: ToolsProbe;
  /** ONIT-71: исчерпание бюджета оформляется контрольной точкой. */
  checkpoint?: boolean;
  /** ONIT-71: файлы, созданные инструментами за прогон. */
  attachmentIds?: string[];
}): ProviderOutcome {
  const {
    reason,
    rounds,
    elapsedMs,
    usageByRound,
    usageTotal,
    toolsCalled,
    lastToolError,
    lastAssistantText,
    providerRunId,
    lastRawPreview,
    lastObservedKeys,
    meterLast = null,
    toolsProbe = 'unknown',
    checkpoint = false,
    attachmentIds = [],
  } = params;

  const detailLines = [
    reason === 'max_rounds'
      ? `Причина: исчерпан лимит раундов (${rounds}).`
      : reason === 'token_budget_exhausted'
        ? `Причина: исчерпан бюджет токенов (${formatGroupedNumber(MAX_TOTAL_TOKENS)}).`
        : 'Причина: исчерпан бюджет времени.',
  ];
  if (lastToolError) detailLines.push(`Последняя ошибка инструмента: ${lastToolError}`);
  if (checkpoint && attachmentIds.length > 0) {
    detailLines.push(`Подготовлено файлов к контрольной точке: ${attachmentIds.length}.`);
  }
  if (lastAssistantText) {
    detailLines.push(
      `Последний ответ модели: ${lastAssistantText.replace(/\s+/g, ' ').trim().slice(0, 600)}`,
    );
  }
  const details = detailLines.join('\n').slice(0, 1900);

  const metadata: Record<string, unknown> = {
    escalation_reason: reason,
    rounds,
    elapsed_ms: elapsedMs,
    tools_called: toolsCalled.slice(0, 20),
  };
  if (typeof usageTotal.total_tokens === 'number') {
    metadata.usage_total_tokens = usageTotal.total_tokens;
  }
  if (lastToolError) metadata.last_tool_error = lastToolError.slice(0, 300);
  if (checkpoint) {
    metadata.checkpoint = true;
    metadata.checkpoint_synthesized = true;
    metadata.remaining_steps = [];
    metadata.next_action = 'Продолжить выполнение задачи';
  }

  const baseSummary =
    reason === 'max_rounds'
      ? 'Агент не завершил задачу за отведённое число раундов.'
      : reason === 'token_budget_exhausted'
        ? 'Агент не завершил задачу в пределах бюджета токенов.'
        : 'Агент не завершил задачу в отведённое время.';
  const result: AgentRunResult = {
    outcome: 'escalate',
    summary: checkpoint
      ? `Агент приостановил работу на контрольной точке: ${baseSummary.replace('Агент не завершил задачу', 'работа не завершена')}`
      : baseSummary,
    details,
    metadata,
    nextOwner: null,
    attachments: [],
    attachmentIds: attachmentIds.slice(0, 20),
    recommendation: null,
    claimedFiles: [],
    coerced: false,
  };

  const diagnostics: LoopDiagnostics = {
    path: 'budget_escalated',
    rounds,
    usage_by_round: usageByRound,
    tools_called: toolsCalled,
    budget_reason: reason,
    elapsed_ms: elapsedMs,
    meter_last: meterLast,
    tools_probe: toolsProbe,
  };

  return {
    ok: true,
    result,
    usage: usageTotal,
    providerRunId,
    rawLength: lastAssistantText.length,
    rawPreview: lastRawPreview,
    observedKeys: lastObservedKeys,
    diagnostics,
  };
}

/**
 * ONIT-62: основной цикл с инструментами.
 *
 * Контекст инструментов передаётся отдельно от RunRequest: модель не видит
 * ключи/workspace, а исполнители (submit_result/будущие create_*) получают
 * Supabase и координаты исполнения только на сервере.
 */
export async function runAgentWithTools(
  request: RunRequest,
  context: ToolContext,
  options: RunToolLoopOptions,
): Promise<ProviderOutcome | ProviderFailure> {
  const deps: Required<Pick<LoopDeps, 'chatRound' | 'runLegacy' | 'executeTool' | 'resolveAttachmentIds' | 'now'>> &
    Pick<LoopDeps, 'toolExecutorDeps'> = {
    chatRound: options.deps?.chatRound ?? chatCompletionRound,
    runLegacy: options.deps?.runLegacy ?? runAgent,
    executeTool: options.deps?.executeTool ?? executeToolCall,
    resolveAttachmentIds:
      options.deps?.resolveAttachmentIds ??
      ((ctx, ids) =>
        resolveGeneratedAttachments(ctx.supabase, {
          workspaceId: ctx.workspaceId,
          taskId: ctx.taskId,
          executionId: ctx.executionId,
          ids,
        })),
    toolExecutorDeps: options.deps?.toolExecutorDeps,
    now: options.deps?.now ?? (() => Date.now()),
  };

  const checkpointPolicy = normalizeCheckpointPolicy(options.checkpointPolicy);
  const createdAttachmentIds: string[] = [];
  const maxRounds = options.maxRounds ?? MAX_ROUNDS;
  const perCallTimeoutMs = options.perCallTimeoutMs ?? ROUND_TIMEOUT_MS;
  const totalBudgetMs = Math.max(
    1,
    Math.min(options.timeoutMs, options.maxTotalTimeoutMs ?? MAX_TOTAL_TIMEOUT_MS),
  );
  const startedAt = deps.now();
  const deadline = startedAt + totalBudgetMs;
  const elapsedMs = () => Math.max(0, deps.now() - startedAt);
  const toolContext: ToolContext = { ...context, deadlineAt: deadline };
  const webToolNames: readonly string[] = RUNTIME_WEB_TOOL_NAMES;

  const tools = buildToolDefinitions(options.tools ?? []);
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const openAiTools = toOpenAiTools(tools);
  const messages: Array<Record<string, unknown>> = buildToolLoopMessages(
    request,
    buildToolPromptSummaries(tools),
  );

  let usageTotal = emptyUsage();
  const usageByRound: ProviderUsage[] = [];
  const toolsCalled: string[] = [];
  let webFetchFailures = 0;
  let webToolCalls = 0;
  let imageToolCalls = 0;
  let pdfConversionCalls = 0;
  let rounds = 0;
  let providerRunId: string | null = null;
  let lastRawPreview = '';
  let lastObservedKeys: string[] = [];
  let lastToolError: string | null = null;
  let lastAssistantText = '';
  let meterLast: string | null = null;
  let toolsProbe: ToolsProbe = 'unknown';
  let timeoutRetryUsed = false;

  const failureWithDiagnostics = (
    failure: ProviderFailure,
    path: LoopDiagnostics['path'],
    extra: Partial<LoopDiagnostics> = {},
  ): ProviderFailure => ({
    ...failure,
    usage: failure.usage ?? (hasUsage(usageTotal) ? usageTotal : null),
    diagnostics: {
      path,
      rounds,
      usage_by_round: usageByRound,
      tools_called: toolsCalled,
      elapsed_ms: elapsedMs(),
      meter_last: meterLast,
      tools_probe: toolsProbe,
      ...extra,
    },
  });

  const checkCancelled = async (): Promise<boolean> => {
    if (!options.isCancelled) return false;
    try {
      return (await options.isCancelled()) === true;
    } catch (err) {
      console.error('[agent-runtime] isCancelled check failed:', err);
      return false;
    }
  };
  const cancelledFailure = (): ProviderFailure =>
    failureWithDiagnostics(
      {
        ok: false,
        code: 'cancelled_by_human',
        message: 'Задача остановлена человеком.',
        usage: hasUsage(usageTotal) ? usageTotal : null,
      },
      'cancelled_by_human',
    );

  const appendMeterForRound = (roundNumber: number): string => {
    const roundsLeft = Math.max(0, maxRounds - roundNumber);
    const timeLeftSec = Math.max(0, Math.ceil((deadline - deps.now()) / 1000));
    const tokensUsed = usageTokens(usageTotal);
    const line = buildMeterLine({ roundsLeft, maxRounds, timeLeftSec, tokensUsed });
    const nearBudget =
      checkpointPolicy.budgetSynthesis &&
      (tokensUsed >= Math.floor(MAX_TOTAL_TOKENS * 0.8) || roundsLeft <= 2 || timeLeftSec <= 30);
    let contentLine = nearBudget
      ? `${line}\n[checkpoint] Бюджет на исходе: если задача не завершена, сдай промежуточный результат через submit_result(outcome=escalate, metadata: {checkpoint:true, remaining_steps:["..."], next_action:"..."}).`
      : line;
    if (webFetchFailures >= WEB_FETCH_FAILURE_WARN_THRESHOLD) {
      contentLine += `\n[warning] web_fetch: ошибок ${webFetchFailures}. Не перебирай новые URL — используй доступные данные или заверши через submit_result.`;
    }
    if (webToolCalls >= MAX_WEB_TOOL_CALLS_PER_RUN) {
      contentLine += `\n[warning] Лимит веб-вызовов (${MAX_WEB_TOOL_CALLS_PER_RUN}) исчерпан: новые вызовы web_search/web_fetch отклоняются. Используй собранные данные, создай нужный файл компактно (для xlsx — 5–20 строк, короткие ячейки до 150 символов) и вызови submit_result.`;
    } else if (webToolCalls >= MAX_WEB_TOOL_CALLS_PER_RUN - 2) {
      contentLine += `\n[warning] Веб-вызовов осталось ${MAX_WEB_TOOL_CALLS_PER_RUN - webToolCalls}: закругляй поиск и переходи к созданию компактного результата и submit_result.`;
    }
    if (imageToolCalls >= MAX_IMAGE_TOOL_CALLS_PER_RUN) {
      contentLine += '\n[warning] Лимит генерации изображений (' + MAX_IMAGE_TOOL_CALLS_PER_RUN + ') исчерпан: новые вызовы generate_image отклоняются.';
    }
    if (pdfConversionCalls >= MAX_PDF_CONVERSION_CALLS_PER_RUN) {
      contentLine += '\n[warning] Лимит конвертаций PDF→DOCX (' + MAX_PDF_CONVERSION_CALLS_PER_RUN + ') исчерпан: новые вызовы convert_pdf_to_docx отклоняются.';
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'tool') {
        messages[i] = {
          ...messages[i],
          content: `${String(messages[i].content ?? '')}\n${contentLine}`,
        };
        meterLast = line;
        return line;
      }
    }
    return line;
  };

  const escalateBudget = (params: Parameters<typeof makeBudgetEscalation>[0]): ProviderOutcome =>
    makeBudgetEscalation({
      ...params,
      checkpoint: checkpointPolicy.budgetSynthesis,
      attachmentIds: createdAttachmentIds,
    });

  const tokenBudgetExceeded = () => usageTokens(usageTotal) >= MAX_TOTAL_TOKENS;

  for (let round = 1; round <= maxRounds; round += 1) {
    rounds = round;
    if (await checkCancelled()) return cancelledFailure();
    let remainingBeforeCall = deadline - deps.now();
    if (remainingBeforeCall <= 0) {
      return escalateBudget({
        reason: 'time_exhausted',
        rounds: round - 1,
        elapsedMs: elapsedMs(),
        usageByRound,
        usageTotal,
        toolsCalled,
        lastToolError,
        lastAssistantText,
        providerRunId,
        lastRawPreview,
        lastObservedKeys,
        meterLast,
        toolsProbe,
      });
    }

    let callTimeout = Math.min(perCallTimeoutMs, remainingBeforeCall);
    let roundResult: ProviderRoundOutcome | ProviderFailure;
    for (;;) {
      try {
        roundResult = await deps.chatRound({
          request,
          messages,
          // Набор инструментов не меняем посреди диалога: провайдеры
          // (MiniMax) могут зависать на смене tools. Лимит веб-вызовов
          // обеспечивается отказом в исполнении ниже (web_budget_exhausted).
          tools: openAiTools,
          timeoutMs: callTimeout,
        });
      } catch (err) {
        return failureWithDiagnostics(
          {
            ok: false,
            code: 'unreachable',
            message: err instanceof Error ? err.message : 'Не удалось подключиться к агенту.',
          },
          'tool_loop_failed',
        );
      }
      // Один повтор раунда после таймаута, если общий бюджет ещё позволяет:
      // медленный ответ модели не должен сразу ронять весь прогон.
      if (roundResult.ok || roundResult.code !== 'timeout' || timeoutRetryUsed) break;
      const remainingAfterTimeout = deadline - deps.now();
      if (remainingAfterTimeout < MIN_TIMEOUT_RETRY_BUDGET_MS) break;
      timeoutRetryUsed = true;
      remainingBeforeCall = remainingAfterTimeout;
      callTimeout = Math.min(perCallTimeoutMs, remainingAfterTimeout);
    }

    if (!roundResult.ok) {
      // Fallback на существующий JSON-путь: только если провайдер отверг tools
      // на первом раунде (400/422) или коннектор заранее помечен как без tools.
      if (roundResult.toolsUnsupported && round === 1) {
        const fallbackTimeout = Math.max(1, deadline - deps.now());
        const legacy = await deps.runLegacy(request, { timeoutMs: fallbackTimeout });
        if (legacy.ok) {
          return {
            ...legacy,
            diagnostics: {
              path: 'legacy_fallback',
              rounds: 0,
              usage_by_round: [],
              tools_called: [],
              fallback_reason: 'tools_unsupported',
              elapsed_ms: elapsedMs(),
              meter_last: meterLast,
              tools_probe: 'unsupported',
            },
          };
        }
        return {
          ...legacy,
          diagnostics: {
            path: 'tool_loop_failed',
            rounds: 0,
            usage_by_round: [],
            tools_called: [],
            fallback_reason: 'tools_unsupported',
            elapsed_ms: elapsedMs(),
            meter_last: meterLast,
            tools_probe: 'unsupported',
          },
        };
      }

      if (roundResult.code === 'timeout' && remainingBeforeCall <= perCallTimeoutMs) {
        return escalateBudget({
          reason: 'time_exhausted',
          rounds: round,
          elapsedMs: elapsedMs(),
          usageByRound,
          usageTotal,
          toolsCalled,
          lastToolError,
          lastAssistantText,
          providerRunId,
          lastRawPreview,
          lastObservedKeys,
          meterLast,
          toolsProbe,
        });
      }

      lastRawPreview = roundResult.rawPreview || lastRawPreview;
      if (roundResult.observedKeys?.length) lastObservedKeys = roundResult.observedKeys;
      return failureWithDiagnostics(roundResult, 'tool_loop_failed');
    }

    usageTotal = addUsage(usageTotal, roundResult.usage);
    usageByRound.push(roundResult.usage);
    providerRunId = roundResult.providerRunId ?? providerRunId;
    lastRawPreview = roundResult.rawPreview || lastRawPreview;
    if (roundResult.observedKeys.length) lastObservedKeys = roundResult.observedKeys;
    if (roundResult.content) lastAssistantText = roundResult.content;
    // ONIT-69: любой tool_call (включая submit_result) — доказательство
    // поддержки function calling этим провайдером.
    if (roundResult.toolCalls.length > 0) toolsProbe = 'supported';

    // ONIT-86: отмена могла прийти, пока модель думала раунд — не исполняем
    // инструменты и не принимаем submit_result, выходим сразу.
    if (await checkCancelled()) return cancelledFailure();

    // Модель не вызвала инструменты: либо legacy JSON (fallback), либо
    // игнорирование tools → bad_response.
    if (roundResult.toolCalls.length === 0) {
      const legacyResult = parseLegacyResultContent(roundResult.content);
      if (legacyResult) {
        return {
          ok: true,
          result: legacyResult,
          usage: usageTotal,
          providerRunId,
          rawLength: roundResult.rawLength,
          rawPreview: roundResult.rawPreview,
          observedKeys: roundResult.observedKeys,
          diagnostics: {
            path: 'legacy_json',
            rounds,
            usage_by_round: usageByRound,
            tools_called: toolsCalled,
            fallback_reason: 'no_tool_calls',
            elapsed_ms: elapsedMs(),
            meter_last: meterLast,
            tools_probe: toolsProbe,
          },
        };
      }
      const message =
        roundResult.finishReason === 'length'
          ? 'Ответ обрезан по лимиту токенов (finish_reason=length) — submit_result не вызван.'
          : 'Модель проигнорировала инструменты и не вызвала submit_result.';
      return failureWithDiagnostics(
        {
          ok: false,
          code: 'bad_response',
          message,
          usage: usageTotal,
          rawPreview: roundResult.rawPreview,
          observedKeys: roundResult.observedKeys,
        },
        'tool_loop_failed',
      );
    }

    const submitCalls = roundResult.toolCalls.filter(
      (call) => call.name === SUBMIT_RESULT_TOOL_NAME,
    );

    if (submitCalls.length > 0) {
      if (roundResult.toolCalls.length > 1) {
        messages.push(assistantMessage(roundResult));
        for (const call of roundResult.toolCalls) {
          messages.push(
            toolMessage(
              call.id,
              call.name === SUBMIT_RESULT_TOOL_NAME
                ? {
                    ok: false,
                    error: 'submit_result_must_be_alone',
                    message: 'submit_result должен быть единственным вызовом в ответе.',
                  }
                : {
                    ok: false,
                    error: 'not_executed',
                    message: 'Вызов не выполнен: в ответе смешан submit_result.',
                  },
            ),
          );
        }
        lastToolError = 'submit_result must be the only tool call';
        // ONIT-63: метр добавляем после каждого раунда с tool-сообщениями.
        appendMeterForRound(round);
        if (tokenBudgetExceeded()) {
          return escalateBudget({
            reason: 'token_budget_exhausted',
            rounds: round,
            elapsedMs: elapsedMs(),
            usageByRound,
            usageTotal,
            toolsCalled,
            lastToolError,
            lastAssistantText,
            providerRunId,
            lastRawPreview,
            lastObservedKeys,
            meterLast,
            toolsProbe,
          });
        }
        continue;
      }

      const call = submitCalls[0];
      const parsedArgs = parseToolArguments(call.argumentsRaw);
      let issues: SubmitResultIssue[] = [];
      let validation: ReturnType<typeof validateSubmitResult> | null = null;

      if (!parsedArgs.ok) {
        issues = [{ path: '$', message: parsedArgs.error }];
      } else {
        validation = validateSubmitResult(parsedArgs.value);
        if (!validation.ok) issues = validation.issues;
      }

      if (validation?.ok && (validation.value.attachmentIds?.length ?? 0) > 0) {
        let missing: string[] = [];
        try {
          const resolved = await deps.resolveAttachmentIds(
            toolContext,
            validation.value.attachmentIds,
          );
          missing = resolved.missing ?? [];
        } catch (err) {
          console.error('[agent-runtime] resolveAttachmentIds failed:', err);
          missing = validation.value.attachmentIds;
        }
        if (missing.length > 0) {
          issues = missing.map((id) => ({
            path: '$.attachment_ids',
            message: `attachment_id ${id} не найден в этом исполнении.`,
          }));
        }
      }

      if (issues.length > 0 || !validation?.ok) {
        messages.push(assistantMessage(roundResult));
        messages.push(
          toolMessage(call.id, {
            ok: false,
            error: 'invalid_arguments',
            issues: issues.length > 0 ? issues : [{ path: '$', message: 'Невалидные аргументы.' }],
          }),
        );
        lastToolError = `submit_result: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ').slice(0, 300)}`;
        appendMeterForRound(round);
        if (tokenBudgetExceeded()) {
          return escalateBudget({
            reason: 'token_budget_exhausted',
            rounds: round,
            elapsedMs: elapsedMs(),
            usageByRound,
            usageTotal,
            toolsCalled,
            lastToolError,
            lastAssistantText,
            providerRunId,
            lastRawPreview,
            lastObservedKeys,
            meterLast,
            toolsProbe,
          });
        }
        continue;
      }

      const result = validation.value.result;
      return {
        ok: true,
        result,
        usage: usageTotal,
        providerRunId,
        rawLength: roundResult.rawLength,
        rawPreview: roundResult.rawPreview,
        observedKeys: roundResult.observedKeys,
        diagnostics: {
          path: 'submit_result',
          rounds,
          usage_by_round: usageByRound,
          tools_called: toolsCalled,
          elapsed_ms: elapsedMs(),
          attachment_ids: validation.value.attachmentIds,
          meter_last: meterLast,
          tools_probe: toolsProbe,
        },
      };
    }

    // Обычные инструменты: выполняем последовательно, результат — untrusted.
    messages.push(assistantMessage(roundResult));
    for (const call of roundResult.toolCalls) {
      if (await checkCancelled()) return cancelledFailure();
      const definition = toolMap.get(call.name);
      let payload: Record<string, unknown>;

      if (!definition) {
        payload = {
          ok: false,
          error: 'unknown_tool',
          message: `Неизвестный инструмент: ${call.name}. Доступны: ${tools.map((t) => t.name).join(', ')}.`,
        };
      } else {
        const parsedArgs = parseToolArguments(call.argumentsRaw);
        if (!parsedArgs.ok) {
          payload = { ok: false, error: 'invalid_arguments', message: parsedArgs.error };
        } else if (deadline - deps.now() <= 0) {
          // Бюджет прогона исчерпан внутри раунда: не тратим платформенное
          // окно на ещё один инструмент, фиксируем терминал через escalate.
          return escalateBudget({
            reason: 'time_exhausted',
            rounds: round,
            elapsedMs: elapsedMs(),
            usageByRound,
            usageTotal,
            toolsCalled,
            lastToolError,
            lastAssistantText,
            providerRunId,
            lastRawPreview,
            lastObservedKeys,
            meterLast,
            toolsProbe,
          });
        } else {
          const isWebTool = webToolNames.includes(definition.name);
          const isImageTool = definition.name === 'generate_image';
          const isPdfConversionTool = definition.name === 'convert_pdf_to_docx';
          const webCapReached = isWebTool && webToolCalls >= MAX_WEB_TOOL_CALLS_PER_RUN;
          const imageCapReached = isImageTool && imageToolCalls >= MAX_IMAGE_TOOL_CALLS_PER_RUN;
          const pdfConversionCapReached =
            isPdfConversionTool && pdfConversionCalls >= MAX_PDF_CONVERSION_CALLS_PER_RUN;
          if (webCapReached) {
            payload = {
              ok: false,
              error: 'web_budget_exhausted',
              message: `Лимит веб-вызовов за прогон (${MAX_WEB_TOOL_CALLS_PER_RUN}) исчерпан: новые вызовы web_search/web_fetch отклоняются. Используй уже полученные данные, создай нужный файл компактно (xlsx — 5–20 строк, короткие ячейки; create_xlsx/create_docx/create_pdf/create_pptx) и вызови submit_result.`,
            };
          } else if (imageCapReached) {
            payload = {
              ok: false,
              error: 'image_budget_exhausted',
              message: 'Лимит генерации изображений за прогон (' + MAX_IMAGE_TOOL_CALLS_PER_RUN + ') исчерпан: используй уже созданные изображения или продолжай без новых.',
            };
          } else if (pdfConversionCapReached) {
            payload = {
              ok: false,
              error: 'conversion_budget_exhausted',
              message: 'Лимит конвертаций PDF→DOCX за прогон (' + MAX_PDF_CONVERSION_CALLS_PER_RUN + ') исчерпан: используй уже созданный DOCX или продолжай без новых конвертаций.',
            };
          } else {
            if (isWebTool) webToolCalls += 1;
            if (isImageTool) imageToolCalls += 1;
            if (isPdfConversionTool) pdfConversionCalls += 1;
            toolsCalled.push(definition.name);
            const exec = await deps.executeTool(
              definition,
              toolContext,
              parsedArgs.value,
              { round },
              deps.toolExecutorDeps,
            );
            payload =
              exec && typeof exec === 'object'
                ? (exec as Record<string, unknown>)
                : { ok: false, error: 'tool_failed', message: 'Инструмент вернул пустой результат.' };
          }
          if (payload.ok === false) {
            if (definition.name === 'web_fetch') webFetchFailures += 1;
            lastToolError = `${definition.name}: ${formatToolError(payload).slice(0, 200)}`;
          } else if (
            typeof payload.attachment_id === 'string' &&
            payload.attachment_id &&
            !createdAttachmentIds.includes(payload.attachment_id)
          ) {
            createdAttachmentIds.push(payload.attachment_id);
          }
        }
      }
      messages.push(toolMessage(call.id, payload));
    }

    // ONIT-63: после раунда инструментов добавляем метр в последнее
    // tool-сообщение; затем проверяем жёсткий бюджет токенов.
    appendMeterForRound(round);
    if (tokenBudgetExceeded()) {
      return escalateBudget({
        reason: 'token_budget_exhausted',
        rounds: round,
        elapsedMs: elapsedMs(),
        usageByRound,
        usageTotal,
        toolsCalled,
        lastToolError,
        lastAssistantText,
        providerRunId,
        lastRawPreview,
        lastObservedKeys,
        meterLast,
        toolsProbe,
      });
    }
  }

  return escalateBudget({
    reason: 'max_rounds',
    rounds,
    elapsedMs: elapsedMs(),
    usageByRound,
    usageTotal,
    toolsCalled,
    lastToolError,
    lastAssistantText,
    providerRunId,
    lastRawPreview,
    lastObservedKeys,
    meterLast,
    toolsProbe,
  });
}
