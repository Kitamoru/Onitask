// ONIT-62: цикл инструментов agent-runtime.
import { describe, it, expect, vi } from 'vitest';
import { runAgentWithTools } from '../../supabase/functions/agent-runtime/loop';
import type { ProviderRoundOutcome, ProviderUsage } from '../../supabase/functions/agent-runtime/provider';
import type { ToolExecutionResult } from '../../supabase/functions/agent-runtime/toolRegistry';

const makeRequest = () => ({
  baseUrl: 'https://example.test',
  apiKey: 'secret-key',
  model: null,
  skills: [],
  autonomy: 'tasks',
  workspaceName: 'Доска',
  task: {
    full_id: 'ONIT-61',
    title: 'Сделать цикл',
    description: 'Описание задачи',
    column: 'in_progress',
    priority: 'high',
    deadline: null,
    is_blocked: false,
    metadata: {},
  },
  comments: [],
  subgraph: [],
});

const makeContext = () => ({
  supabase: {} as never,
  workspaceId: 'ws-1',
  taskId: 'task-1',
  executionId: 'exec-1',
  runId: 'run-1',
  agentName: 'agent-1',
  baseUrl: 'https://example.test',
  apiKey: 'secret-key',
  uploadedBy: 'worker-1',
});

const usage = (total: number, model = 'test-model'): ProviderUsage => ({
  model,
  prompt_tokens: total - 10,
  completion_tokens: 10,
  total_tokens: total,
});

const roundOutcome = (
  over: Partial<ProviderRoundOutcome>,
): ProviderRoundOutcome => ({
  ok: true,
  content: '',
  toolCalls: [],
  usage: usage(100),
  providerRunId: 'run-provider',
  finishReason: 'stop',
  rawLength: 10,
  rawPreview: 'raw',
  observedKeys: ['choices'],
  ...over,
});

const submitArgs = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    outcome: 'review',
    summary: 'Готово',
    details: 'Подробный результат работы',
    ...over,
  });

const submitRound = (args = submitArgs(), id = 'submit-1') =>
  roundOutcome({
    toolCalls: [{ id, name: 'submit_result', argumentsRaw: args }],
    finishReason: 'tool_calls',
  });

function messagesOf(mockFn: unknown, callIndex: number): Array<Record<string, unknown>> {
  const calls = (mockFn as { mock: { calls: unknown[][] } }).mock.calls;
  const arg = calls[callIndex][0] as { messages: Array<Record<string, unknown>> };
  return arg.messages;
}

const echoTool = () => {
  const execute = vi.fn(
    async (_ctx: unknown, args: Record<string, unknown>): Promise<ToolExecutionResult> => ({
      ok: true,
      result: { echoed: args.text },
    }),
  );
  return {
    tool: {
      name: 'echo',
      description: 'Вернуть текст',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute,
    },
    execute,
  };
};

const baseExecutorDeps = {
  checkRateLimit: async () => null,
  logToolCall: async () => {},
};

describe('runAgentWithTools', () => {
  it('доходит до submit_result с первого раунда и передаёт tools в провайдера', async () => {
    const chatRound = vi.fn(async () => submitRound());
    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.outcome).toBe('review');
    expect(outcome.diagnostics).toMatchObject({
      path: 'submit_result',
      rounds: 1,
      tools_probe: 'supported',
      meter_last: null,
    });
    const options = (chatRound as never as { mock: { calls: unknown[][] } }).mock.calls[0][0] as {
      tools: Array<{ function: { name: string } }>;
      messages: Array<{ role: string; content: string }>;
    };
    expect(options.tools.some((t) => t.function.name === 'submit_result')).toBe(true);
    expect(options.messages[1].content).toContain('Выполни задачу и вызови submit_result');
    expect(options.messages[1].content).not.toContain('=== ПРАВИЛА И СХЕМА ВАЛИДАЦИИ JSON ===');
  });

  it('выполняет инструмент, передаёт tool-сообщение в следующем раунде и суммирует usage', async () => {
    const { tool, execute } = echoTool();
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [{ id: 'call-1', name: 'echo', argumentsRaw: '{"text":"привет"}' }],
          finishReason: 'tool_calls',
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [tool],
      deps: {
        chatRound: chatRound as never,
        toolExecutorDeps: baseExecutorDeps,
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(outcome.usage).toMatchObject({ total_tokens: 200 });
    expect(outcome.diagnostics).toMatchObject({
      path: 'submit_result',
      rounds: 2,
      tools_called: ['echo'],
    });
    const secondMessages = messagesOf(chatRound, 1);
    const assistant = secondMessages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(assistant?.tool_calls).toHaveLength(1);
    const toolMsg = secondMessages.find((m) => m.role === 'tool');
    expect(toolMsg?.tool_call_id).toBe('call-1');
    expect(String(toolMsg?.content)).toMatch(/^<tool_result id="[0-9a-f-]{36}">/);
    expect(String(toolMsg?.content)).toContain('привет');
  });

  it('невалидный submit_result возвращается как tool-ошибка, модель исправляется', async () => {
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(submitRound(submitArgs({ extra_key: true })))
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.diagnostics?.rounds).toBe(2);
    const second = messagesOf(chatRound, 1);
    const toolMsg = second.filter((m) => m.role === 'tool').at(-1);
    expect(String(toolMsg?.content)).toContain('invalid_arguments');
    expect(String(toolMsg?.content)).toContain('extra_key');
  });

  it('неизвестный инструмент и ошибка инструмента возвращаются модели, цикл продолжается', async () => {
    const { tool } = echoTool();
    tool.execute.mockResolvedValueOnce({ ok: false, error: 'boom', message: 'Не вышло' });
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [
            { id: 'call-1', name: 'echo', argumentsRaw: '{"text":"a"}' },
            { id: 'call-2', name: 'nope', argumentsRaw: '{}' },
          ],
          finishReason: 'tool_calls',
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [tool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps },
    });

    expect(outcome.ok).toBe(true);
    const second = messagesOf(chatRound, 1);
    const toolsMsgs = second.filter((m) => m.role === 'tool');
    expect(String(toolsMsgs[0].content)).toContain('boom');
    expect(String(toolsMsgs[1].content)).toContain('unknown_tool');
  });

  it('смешивать submit_result с другим инструментом нельзя', async () => {
    const { tool, execute } = echoTool();
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [
            { id: 'call-1', name: 'submit_result', argumentsRaw: submitArgs() },
            { id: 'call-2', name: 'echo', argumentsRaw: '{"text":"x"}' },
          ],
          finishReason: 'tool_calls',
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [tool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps },
    });

    expect(outcome.ok).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    const second = messagesOf(chatRound, 1);
    expect(second.some((m) => String(m.content).includes('submit_result_must_be_alone'))).toBe(true);
    expect(second.some((m) => String(m.content).includes('not_executed'))).toBe(true);
  });

  it('невалидный attachment_id возвращается модели как ошибка аргументов', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const resolveAttachmentIds = vi
      .fn()
      .mockResolvedValueOnce({ manifest: [], missing: [id] })
      .mockResolvedValueOnce({ manifest: [], missing: [] });
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(submitRound(submitArgs({ attachment_ids: [id] })))
      .mockResolvedValueOnce(submitRound(submitArgs({ attachment_ids: [] })));

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never, resolveAttachmentIds },
    });

    expect(outcome.ok).toBe(true);
    expect(resolveAttachmentIds).toHaveBeenCalledTimes(1);
    const second = messagesOf(chatRound, 1);
    expect(String(second.at(-1)?.content)).toContain('attachment_id');
  });

  it('исчерпание MAX_ROUNDS → синтетический escalate с причиной', async () => {
    const { tool } = echoTool();
    const chatRound = vi.fn(async () =>
      roundOutcome({
        toolCalls: [{ id: 'call-x', name: 'echo', argumentsRaw: '{"text":"loop"}' }],
        finishReason: 'tool_calls',
      }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      maxRounds: 2,
      tools: [tool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps },
    });

    expect(chatRound).toHaveBeenCalledTimes(2);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.outcome).toBe('escalate');
    expect(outcome.result.metadata).toMatchObject({
      escalation_reason: 'max_rounds',
      rounds: 2,
      tools_called: ['echo', 'echo'],
    });
    expect(outcome.result.details).toContain('лимит раундов');
    expect(outcome.diagnostics).toMatchObject({ path: 'budget_escalated', budget_reason: 'max_rounds' });
  });

  it('исчерпание времени → escalate time_exhausted', async () => {
    let now = 0;
    const { tool } = echoTool();
    const chatRound = vi.fn(async () => {
      now = 1000;
      return roundOutcome({
        toolCalls: [{ id: 'call-x', name: 'echo', argumentsRaw: '{"text":"slow"}' }],
        finishReason: 'tool_calls',
      });
    });

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 1000,
      maxTotalTimeoutMs: 1000,
      tools: [tool],
      deps: {
        chatRound: chatRound as never,
        now: () => now,
        toolExecutorDeps: baseExecutorDeps,
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.outcome).toBe('escalate');
    expect(outcome.result.metadata).toMatchObject({ escalation_reason: 'time_exhausted' });
    expect(outcome.result.details).toContain('бюджет времени');
  });

  it('таймаут раунда повторяется один раз и завершает прогон, если бюджет остался', async () => {
    let now = 0;
    const chatRound = vi
      .fn()
      .mockImplementationOnce(async () => {
        now = 45_000;
        return { ok: false, code: 'timeout', message: 'timeout', usage: null };
      })
      .mockImplementationOnce(async () => submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      perCallTimeoutMs: 45_000,
      deps: { chatRound: chatRound as never, now: () => now },
    });

    expect(outcome.ok).toBe(true);
    expect(chatRound).toHaveBeenCalledTimes(2);
  });

  it('повтор таймаута не запускается, если до конца общего бюджета меньше 15 с', async () => {
    let now = 0;
    const chatRound = vi.fn(async () => {
      now = 110_000;
      return { ok: false, code: 'timeout', message: 'timeout', usage: null };
    });

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      perCallTimeoutMs: 45_000,
      deps: { chatRound: chatRound as never, now: () => now },
    });

    expect(chatRound).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
  });

  it('два таймаута раунда подряд → ProviderFailure(timeout), без третьего вызова', async () => {
    const chatRound = vi.fn(async () => ({
      ok: false,
      code: 'timeout',
      message: 'timeout',
      usage: null,
    }));

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      perCallTimeoutMs: 45_000,
      deps: { chatRound: chatRound as never },
    });

    expect(chatRound).toHaveBeenCalledTimes(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('timeout');
    expect(outcome.diagnostics).toMatchObject({ path: 'tool_loop_failed', rounds: 1 });
  });

  it('toolsUnsupported на первом раунде → fallback на legacy runAgent', async () => {
    const chatRound = vi.fn(async () => ({
      ok: false,
      code: 'bad_response',
      message: 'tools not supported',
      status: 400,
      toolsUnsupported: true,
    }));
    const legacyResult = {
      outcome: 'review',
      summary: 'Legacy result',
      details: 'Legacy details',
      metadata: {},
      nextOwner: null,
      attachments: [],
      recommendation: null,
      claimedFiles: [],
      coerced: false,
    };
    const runLegacy = vi.fn(async () => ({
      ok: true,
      result: legacyResult,
      usage: usage(50),
      providerRunId: 'legacy-run',
      rawLength: 10,
      rawPreview: 'legacy',
      observedKeys: ['outcome'],
    }));

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never, runLegacy: runLegacy as never },
    });

    expect(runLegacy).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.summary).toBe('Legacy result');
    expect(outcome.diagnostics).toMatchObject({
      path: 'legacy_fallback',
      fallback_reason: 'tools_unsupported',
      tools_probe: 'unsupported',
    });
  });

  it('ответ без tool_calls, но с legacy JSON → результат path legacy_json', async () => {
    const chatRound = vi.fn(async () =>
      roundOutcome({
        content: JSON.stringify({
          outcome: 'review',
          summary: 'Готово',
          details: 'Подробности',
        }),
      }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.summary).toBe('Готово');
    expect(outcome.diagnostics).toMatchObject({ path: 'legacy_json', tools_probe: 'unknown' });
  });

  it('ответ без tool_calls и без JSON → bad_response', async () => {
    const chatRound = vi.fn(async () =>
      roundOutcome({ content: 'Просто текст, игнорирую инструменты' }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('bad_response');
    expect(outcome.message).toContain('проигнорировала инструменты');
  });
});

// ============================================================================
// ONIT-63: метр бюджета и token cap
// ============================================================================

describe('ONIT-63: meter и бюджет токенов', () => {
  it('после раунда инструментов добавляет [meter] в последнее tool-сообщение и хранит meter_last', async () => {
    const { tool } = echoTool();
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [{ id: 'call-1', name: 'echo', argumentsRaw: '{"text":"a"}' }],
          finishReason: 'tool_calls',
          usage: usage(100),
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [tool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const second = messagesOf(chatRound, 1);
    const toolMsg = second.filter((m) => m.role === 'tool').at(-1);
    const content = String(toolMsg?.content);
    expect(content).toContain('</tool_result>');
    expect(content).toContain('[meter] раундов осталось: 9 из 10');
    expect(content).toContain('токенов: 100 из 100 000');
    expect(outcome.diagnostics?.meter_last).toContain('[meter] раундов осталось: 9 из 10');
  });

  it('метр убывает по раундам и времени, токены растут', async () => {
    const { tool } = echoTool();
    let now = 0;
    const chatRound = vi
      .fn()
      .mockImplementationOnce(async () => {
        now += 10_000;
        return roundOutcome({
          toolCalls: [{ id: 'call-1', name: 'echo', argumentsRaw: '{"text":"1"}' }],
          finishReason: 'tool_calls',
          usage: usage(100),
        });
      })
      .mockImplementationOnce(async () => {
        now += 10_000;
        return roundOutcome({
          toolCalls: [{ id: 'call-2', name: 'echo', argumentsRaw: '{"text":"2"}' }],
          finishReason: 'tool_calls',
          usage: usage(200),
        });
      })
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [tool],
      deps: {
        chatRound: chatRound as never,
        toolExecutorDeps: baseExecutorDeps,
        now: () => now,
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const third = messagesOf(chatRound, 2);
    const toolMsgs = third.filter((m) => m.role === 'tool');
    const firstMeterMsg = String(toolMsgs[0]?.content);
    const secondMeterMsg = String(toolMsgs[1]?.content);
    expect(firstMeterMsg).toContain('раундов осталось: 9 из 10');
    expect(firstMeterMsg).toContain('токенов: 100 из 100 000');
    expect(secondMeterMsg).toContain('раундов осталось: 8 из 10');
    expect(secondMeterMsg).toContain('токенов: 300 из 100 000');
    // Время стартовало с 120 с; после двух «потраченных» по 10 с — 100 с.
    expect(secondMeterMsg).toContain('времени: 100 с');
    expect(outcome.diagnostics?.meter_last).toContain('раундов осталось: 8 из 10');
  });

  it('невалидный submit_result получает метр в tool-ошибке', async () => {
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [{ id: 's1', name: 'submit_result', argumentsRaw: submitArgs({ bad: 1 }) }],
          finishReason: 'tool_calls',
          usage: usage(50),
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      deps: { chatRound: chatRound as never, now: () => 0 },
    });

    expect(outcome.ok).toBe(true);
    const second = messagesOf(chatRound, 1);
    const toolMsg = second.filter((m) => m.role === 'tool').at(-1);
    expect(String(toolMsg?.content)).toContain('invalid_arguments');
    expect(String(toolMsg?.content)).toContain('[meter] раундов осталось: 9 из 10');
  });

  it('превышение 100 000 токенов после раунда → escalate token_budget_exhausted', async () => {
    const { tool } = echoTool();
    const chatRound = vi.fn(async () =>
      roundOutcome({
        toolCalls: [{ id: 'call-1', name: 'echo', argumentsRaw: '{"text":"x"}' }],
        finishReason: 'tool_calls',
        usage: usage(100_000),
      }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [tool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(chatRound).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.outcome).toBe('escalate');
    expect(outcome.result.metadata).toMatchObject({ escalation_reason: 'token_budget_exhausted' });
    expect(outcome.result.details).toContain('100 000');
    expect(outcome.diagnostics).toMatchObject({
      path: 'budget_escalated',
      budget_reason: 'token_budget_exhausted',
    });
    expect(outcome.diagnostics?.meter_last).toContain('токенов: 100 000 из 100 000');
  });

  it('после 3 ошибок web_fetch в раунде добавляет предупреждение прекратить перебор URL', async () => {
    const failingFetch = {
      name: 'web_fetch',
      description: 'Загрузить страницу',
      parameters: { type: 'object', properties: { url: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute: vi.fn(async () => ({
        ok: false,
        error: 'http_error',
        status: 404,
        message: 'Страница ответила HTTP 404.',
      })),
    };
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [
            { id: 'wf-1', name: 'web_fetch', argumentsRaw: '{"url":"https://a.example/"}' },
            { id: 'wf-2', name: 'web_fetch', argumentsRaw: '{"url":"https://b.example/"}' },
            { id: 'wf-3', name: 'web_fetch', argumentsRaw: '{"url":"https://c.example/"}' },
          ],
          finishReason: 'tool_calls',
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [failingFetch],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(outcome.ok).toBe(true);
    const second = messagesOf(chatRound, 1);
    const toolMsgs = second.filter((m) => m.role === 'tool');
    const content = String(toolMsgs.at(-1)?.content);
    expect(content).toContain('[warning] web_fetch: ошибок 3');
    expect(content).toContain('Не перебирай новые URL');
  });

  it('передаёт инструменту дедлайн прогона в ToolContext', async () => {
    let now = 5000;
    const captured: Array<number | undefined> = [];
    const echo = {
      name: 'echo',
      description: 'Вернуть текст',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute: vi.fn(async (ctx: { deadlineAt?: number }) => {
        captured.push(ctx.deadlineAt);
        return { ok: true };
      }),
    };
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [{ id: 'call-d', name: 'echo', argumentsRaw: '{"text":"x"}' }],
          finishReason: 'tool_calls',
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 60_000,
      tools: [echo],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => now },
    });

    expect(outcome.ok).toBe(true);
    expect(captured).toEqual([65_000]);
  });

  it('исчерпание времени внутри раунда не запускает инструмент и завершает time_exhausted', async () => {
    let now = 0;
    const execute = vi.fn(async () => ({ ok: true }));
    const slowTool = {
      name: 'echo',
      description: 'Вернуть текст',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute,
    };
    const chatRound = vi.fn(async () => {
      now = 1001;
      return roundOutcome({
        toolCalls: [{ id: 'call-t', name: 'echo', argumentsRaw: '{"text":"x"}' }],
        finishReason: 'tool_calls',
      });
    });

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 1000,
      maxTotalTimeoutMs: 1000,
      tools: [slowTool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => now },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.metadata).toMatchObject({ escalation_reason: 'time_exhausted' });
  });

  it('веб-вызовы ограничены 6 за прогон: лишний вызов не выполняется, инструменты отключаются', async () => {
    const execute = vi.fn(async () => ({ ok: true, results: [] }));
    const webTool = {
      name: 'web_search',
      description: 'Поиск',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute,
    };
    const toolsSeen: string[][] = [];
    let roundCalls = 0;
    const chatRound = vi.fn(async (options: { tools: Array<{ function: { name: string } }> }) => {
      toolsSeen.push(options.tools.map((t) => t.function.name));
      roundCalls += 1;
      if (roundCalls <= 6) {
        return roundOutcome({
          toolCalls: [{ id: `w-${roundCalls}`, name: 'web_search', argumentsRaw: '{"query":"q"}' }],
          finishReason: 'tool_calls',
        });
      }
      return submitRound();
    });

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [webTool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(outcome.ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(6);
    expect(toolsSeen[5]).toContain('web_search');
    // набор tools не меняется посреди диалога (провайдеры могут зависать)
    expect(toolsSeen[6]).toContain('web_search');
    expect(toolsSeen[6]).toContain('submit_result');
    const seventhMessages = messagesOf(chatRound, 6);
    const lastTool = seventhMessages.filter((m) => m.role === 'tool').at(-1);
    expect(String(lastTool?.content)).toContain('Лимит веб-вызовов (6) исчерпан');
  });

  it('вызов web_search сверх лимита возвращает web_budget_exhausted без исполнения', async () => {
    const execute = vi.fn(async () => ({ ok: true, results: [] }));
    const webTool = {
      name: 'web_search',
      description: 'Поиск',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute,
    };
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: Array.from({ length: 8 }, (_, i) => ({
            id: `c-${i}`,
            name: 'web_search',
            argumentsRaw: '{"query":"q"}',
          })),
          finishReason: 'tool_calls',
        }),
      )
      .mockResolvedValueOnce(submitRound());

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [webTool],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(outcome.ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(6);
    const secondMessages = messagesOf(chatRound, 1);
    const toolMsgs = secondMessages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(8);
    expect(String(toolMsgs[6]?.content)).toContain('web_budget_exhausted');
    expect(String(toolMsgs[7]?.content)).toContain('web_budget_exhausted');
  });

  it('ONIT-86: отмена до первого раунда не вызывает провайдера и помечается cancelled_by_human', async () => {
    const chatRound = vi.fn(async () => submitRound());
    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      isCancelled: async () => true,
      deps: { chatRound: chatRound as never, now: () => 0 },
    });

    expect(chatRound).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('cancelled_by_human');
    expect(outcome.diagnostics?.path).toBe('cancelled_by_human');
  });

  it('ONIT-86: отмена во время раунда инструментов останавливает цикл до следующего раунда', async () => {
    let toolExecuted = false;
    const execute = vi.fn(async () => {
      toolExecuted = true;
      return { ok: true, result: { echoed: 'ok' } };
    });
    const echo = {
      name: 'echo',
      description: 'Вернуть текст',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute,
    };
    const chatRound = vi.fn(async () =>
      roundOutcome({
        toolCalls: [{ id: 'c-1', name: 'echo', argumentsRaw: '{"text":"hi"}' }],
        finishReason: 'tool_calls',
      }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [echo],
      isCancelled: async () => toolExecuted,
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(chatRound).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('cancelled_by_human');
    expect(outcome.diagnostics?.path).toBe('cancelled_by_human');
    expect(outcome.diagnostics?.rounds).toBe(2);
  });

  it('ONIT-86: отмена после ответа модели, но до инструментов, не исполняет инструменты', async () => {
    const execute = vi.fn(async () => ({ ok: true, result: {} }));
    const echo = {
      name: 'echo',
      description: 'Вернуть текст',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      governance: 'runtime' as const,
      quotaKind: 'none' as const,
      execute,
    };
    const chatRound = vi.fn(async () =>
      roundOutcome({
        toolCalls: [{ id: 'c-1', name: 'echo', argumentsRaw: '{"text":"hi"}' }],
        finishReason: 'tool_calls',
      }),
    );
    const isCancelled = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      tools: [echo],
      isCancelled,
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps, now: () => 0 },
    });

    expect(chatRound).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('cancelled_by_human');
  });
});
