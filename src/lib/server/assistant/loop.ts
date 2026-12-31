// src/lib/server/assistant/loop.ts
// Tool-loop ассистента: до maxToolCalls вызовов инструментов, общий дедлайн.
// Провайдер и исполнитель инструментов инжектируются — цикл проверяется тестами.

import { ASSISTANT_DEFAULTS, truncateAssistantText } from './policy';
import type { AssistantProviderResult, ProviderToolCall, ProviderUsage } from './provider';
import type { ProviderToolDef } from './providerTypes';

export function parseToolArguments(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

function sumUsage(total: ProviderUsage | null, next: ProviderUsage | null): ProviderUsage | null {
  if (!next) return total;
  if (!total) return { ...next };
  const add = (a: number | null, b: number | null) =>
    a === null && b === null ? null : (a ?? 0) + (b ?? 0);
  return {
    prompt_tokens: add(total.prompt_tokens, next.prompt_tokens),
    completion_tokens: add(total.completion_tokens, next.completion_tokens),
    total_tokens: add(total.total_tokens, next.total_tokens),
  };
}

export interface AssistantLoopResult {
  ok: boolean;
  answer: string;
  code?: string;
  message?: string;
  toolNames: string[];
  usage: ProviderUsage | null;
  rounds: number;
  generatedFileToolCalls: string[];
}

export async function runAssistantToolLoop(params: {
  messages: Array<Record<string, unknown>>;
  tools: ProviderToolDef[];
  deadlineAt: number;
  maxToolCalls?: number;
  callProvider: (input: {
    messages: Array<Record<string, unknown>>;
    tools: ProviderToolDef[];
    timeoutMs: number;
  }) => Promise<AssistantProviderResult>;
  executeTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  now?: () => number;
}): Promise<AssistantLoopResult> {
  const now = params.now ?? (() => Date.now());
  const maxToolCalls = params.maxToolCalls ?? ASSISTANT_DEFAULTS.maxToolCalls;
  const messages: Array<Record<string, unknown>> = params.messages.slice();
  const toolNames: string[] = [];
  const generatedFileToolCalls: string[] = [];
  let usage: ProviderUsage | null = null;
  let toolCallsUsed = 0;
  let rounds = 0;
  let finalNudgeSent = false;
  let forceNoTools = false;
  let emptyRetries = 0;
  const maxRounds = maxToolCalls + 4;

  while (rounds < maxRounds) {
    const timeLeft = params.deadlineAt - now();
    if (timeLeft <= 500) {
      return {
        ok: false,
        answer: '',
        code: 'timeout',
        message: 'Время на ответ истекло.',
        toolNames,
        usage,
        rounds,
        generatedFileToolCalls,
      };
    }
    rounds += 1;
    const allowTools = !forceNoTools && toolCallsUsed < maxToolCalls && params.tools.length > 0;
    if (!allowTools && !finalNudgeSent) {
      messages.push({
        role: 'system',
        content:
          'Лимит вызовов инструментов исчерпан. Не вызывай инструменты — ответь пользователю обычным текстом по уже собранным данным.',
      });
      finalNudgeSent = true;
    }
    const result = await params.callProvider({
      messages,
      tools: allowTools ? params.tools : [],
      timeoutMs: Math.max(1000, timeLeft),
    });
    if (!result.ok) {
      if (result.code === 'empty_response' && emptyRetries < 1) {
        emptyRetries += 1;
        forceNoTools = true;
        messages.push({
          role: 'system',
          content: 'Ответь пользователю обычным текстом без вызова инструментов, опираясь на уже полученные данные.',
        });
        continue;
      }
      return {
        ok: false,
        answer: '',
        code: result.code,
        message: result.message,
        toolNames,
        usage,
        rounds,
        generatedFileToolCalls,
      };
    }
    usage = sumUsage(usage, result.usage);

    if (result.toolCalls.length === 0 || !allowTools) {
      if (result.toolCalls.length > 0 && !result.content.trim()) {
        return {
          ok: false,
          answer: '',
          code: 'tool_limit',
          message: 'Модель превысила лимит инструментов.',
          toolNames,
          usage,
          rounds,
          generatedFileToolCalls,
        };
      }
      const answer = truncateAssistantText(result.content.trim(), ASSISTANT_DEFAULTS.maxAnswerChars);
      if (!answer) {
        return {
          ok: false,
          answer: '',
          code: 'empty_response',
          message: 'Пустой ответ модели.',
          toolNames,
          usage,
          rounds,
          generatedFileToolCalls,
        };
      }
      return {
        ok: true,
        answer,
        toolNames,
        usage,
        rounds,
        generatedFileToolCalls,
      };
    }

    const assistantToolCalls = result.toolCalls.map((call: ProviderToolCall) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.argumentsRaw },
    }));
    messages.push({
      role: 'assistant',
      content: result.content || null,
      tool_calls: assistantToolCalls,
    });

    for (const call of result.toolCalls) {
      if (toolCallsUsed >= maxToolCalls) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify({
            ok: false,
            error: 'tool_limit',
            message: 'Лимит вызовов инструментов исчерпан — ответь по уже собранным данным.',
          }),
        });
        continue;
      }
      toolCallsUsed += 1;
      toolNames.push(call.name);
      if (call.name.startsWith('create_')) generatedFileToolCalls.push(call.name);
      const args = parseToolArguments(call.argumentsRaw);
      let output: string;
      if (!args) {
        output = JSON.stringify({ ok: false, error: 'invalid_arguments', message: 'Аргументы не JSON-объект.' });
      } else {
        try {
          output = await params.executeTool(call.name, args);
        } catch (err) {
          output = JSON.stringify({
            ok: false,
            error: 'tool_failed',
            message: err instanceof Error ? err.message.slice(0, 200) : 'Ошибка инструмента.',
          });
        }
      }
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: truncateAssistantText(output, ASSISTANT_DEFAULTS.maxToolResultChars),
      });
    }
  }

  return {
    ok: false,
    answer: '',
    code: 'too_many_rounds',
    message: 'Превышено число раундов с инструментами.',
    toolNames,
    usage,
    rounds,
    generatedFileToolCalls,
  };
}
