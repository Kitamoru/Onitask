// Лимиты тяжёлых платформенных инструментов в цикле: 2 вызова на прогон.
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
    full_id: 'ONIT-201',
    title: 'Медиа',
    description: 'Описание',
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

const usage = (total: number): ProviderUsage => ({
  model: 'test-model',
  prompt_tokens: total - 10,
  completion_tokens: 10,
  total_tokens: total,
});

const roundOutcome = (over: Partial<ProviderRoundOutcome>): ProviderRoundOutcome => ({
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

const submitArgs = () =>
  JSON.stringify({
    outcome: 'review',
    summary: 'Готово',
    details: 'Подробный результат работы',
  });

const submitRound = () =>
  roundOutcome({
    toolCalls: [{ id: 'submit-1', name: 'submit_result', argumentsRaw: submitArgs() }],
    finishReason: 'tool_calls',
  });

const baseExecutorDeps = {
  checkQuota: async () => null,
  checkRateLimit: async () => null,
  logToolCall: async () => {},
};

function messagesOf(mockFn: unknown, callIndex: number): Array<Record<string, unknown>> {
  const calls = (mockFn as { mock: { calls: unknown[][] } }).mock.calls;
  const arg = calls[callIndex][0] as { messages: Array<Record<string, unknown>> };
  return arg.messages;
}

const mediaTool = (name: string) => {
  const execute = vi.fn(async (): Promise<ToolExecutionResult> => ({
    ok: true,
    attachment_id: 'att-' + name,
  }));
  return {
    execute,
    tool: {
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      governance: 'runtime' as const,
      quotaKind: 'board' as const,
      execute,
    },
  };
};

async function runThreeCalls(name: string, args: string) {
  const { tool, execute } = mediaTool(name);
  const chatRound = vi
    .fn()
    .mockResolvedValueOnce(
      roundOutcome({
        toolCalls: [
          { id: 'call-1', name, argumentsRaw: args },
          { id: 'call-2', name, argumentsRaw: args },
          { id: 'call-3', name, argumentsRaw: args },
        ],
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
  return { outcome, execute, chatRound };
}

describe('runAgentWithTools: лимиты generate_image и convert_pdf_to_docx', () => {
  it('generate_image выполняется не более двух раз, третий вызов отклоняется', async () => {
    const { outcome, execute, chatRound } = await runThreeCalls('generate_image', '{"prompt":"кот"}');
    expect(outcome.ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
    const second = messagesOf(chatRound, 1);
    const toolMessages = second.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(3);
    expect(String(toolMessages[2].content)).toContain('image_budget_exhausted');
    expect(String(toolMessages[2].content)).toContain('generate_image');
  });

  it('convert_pdf_to_docx выполняется не более двух раз, третий вызов отклоняется', async () => {
    const { outcome, execute, chatRound } = await runThreeCalls(
      'convert_pdf_to_docx',
      '{"attachment_id":"att-pdf"}',
    );
    expect(outcome.ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
    const second = messagesOf(chatRound, 1);
    const toolMessages = second.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(3);
    expect(String(toolMessages[2].content)).toContain('conversion_budget_exhausted');
    expect(String(toolMessages[2].content)).toContain('convert_pdf_to_docx');
  });

  it('ошибка инструмента тоже расходует лимит попытки', async () => {
    const { tool, execute } = mediaTool('generate_image');
    execute
      .mockResolvedValueOnce({ ok: false, error: 'image_timeout', message: 'timeout' })
      .mockResolvedValueOnce({ ok: true, attachment_id: 'att-1' });
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [
            { id: 'call-1', name: 'generate_image', argumentsRaw: '{"prompt":"a"}' },
            { id: 'call-2', name: 'generate_image', argumentsRaw: '{"prompt":"b"}' },
            { id: 'call-3', name: 'generate_image', argumentsRaw: '{"prompt":"c"}' },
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
    expect(execute).toHaveBeenCalledTimes(2);
    const toolMessages = messagesOf(chatRound, 1).filter((m) => m.role === 'tool');
    expect(String(toolMessages[2].content)).toContain('image_budget_exhausted');
  });
});
