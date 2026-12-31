// ONIT-71: контрольные точки — политика, контекст, submit_result, цикл и промпт.
import { describe, it, expect, vi } from 'vitest';
import {
  normalizeCheckpointPolicy,
  applyCheckpointPolicyToMetadata,
} from '../../supabase/functions/agent-runtime/checkpointPolicy';
import { buildCheckpointContext } from '../../supabase/functions/agent-runtime/checkpointContext';
import { validateSubmitResult } from '../../supabase/functions/agent-runtime/submitResult';
import { runAgentWithTools } from '../../supabase/functions/agent-runtime/loop';
import { buildLegacyMessages, buildToolLoopMessages } from '../../supabase/functions/agent-runtime/provider';
import type { ProviderRoundOutcome, ProviderUsage } from '../../supabase/functions/agent-runtime/provider';
import type { ToolExecutionResult } from '../../supabase/functions/agent-runtime/toolRegistry';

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

const makeRequest = (over: Record<string, unknown> = {}) => ({
  baseUrl: 'https://example.test',
  apiKey: 'secret-key',
  model: null,
  skills: [],
  autonomy: 'tasks',
  workspaceName: 'Доска',
  task: {
    full_id: 'ONIT-71',
    title: 'Контрольная точка',
    description: 'Описание',
    column: 'backlog',
    priority: null,
    deadline: null,
    is_blocked: false,
    metadata: {},
  },
  comments: [],
  subgraph: [],
  ...over,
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

describe('ONIT-71: политика контрольных точек', () => {
  it('по умолчанию plan + budget, never имеет приоритет', () => {
    const def = normalizeCheckpointPolicy(undefined);
    expect(def).toMatchObject({
      modelInitiated: true,
      budgetSynthesis: true,
      promoteAllEscalations: false,
      never: false,
    });

    const never = normalizeCheckpointPolicy(['plan', 'budget', 'never']);
    expect(never).toMatchObject({
      never: true,
      modelInitiated: false,
      budgetSynthesis: false,
      promoteAllEscalations: false,
    });

    const always = normalizeCheckpointPolicy(['always']);
    expect(always).toMatchObject({
      modelInitiated: true,
      budgetSynthesis: true,
      promoteAllEscalations: true,
    });

    const budgetOnly = normalizeCheckpointPolicy('budget');
    expect(budgetOnly).toMatchObject({
      modelInitiated: false,
      budgetSynthesis: true,
      promoteAllEscalations: false,
    });

    expect(normalizeCheckpointPolicy([])).toMatchObject({ modelInitiated: false, budgetSynthesis: false });
    expect(normalizeCheckpointPolicy('unknown-token')).toMatchObject({
      modelInitiated: true,
      budgetSynthesis: true,
    });
  });

  it('applyCheckpointPolicyToMetadata: never/always/plan/budget', () => {
    const base = { checkpoint: true, remaining_steps: [' шаг '], next_action: ' ждать ' };
    expect(applyCheckpointPolicyToMetadata(base, normalizeCheckpointPolicy(['never']))).toEqual({});

    const always = applyCheckpointPolicyToMetadata(
      { escalation_reason: 'out_of_scope' },
      normalizeCheckpointPolicy(['always']),
    );
    expect(always).toMatchObject({
      escalation_reason: 'out_of_scope',
      checkpoint: true,
      remaining_steps: [],
      next_action: 'Жду решения человека',
    });

    const alwaysWithSteps = applyCheckpointPolicyToMetadata(
      { remaining_steps: ['a', 'b'], next_action: 'подтвердить' },
      normalizeCheckpointPolicy(['always']),
    );
    expect(alwaysWithSteps).toMatchObject({
      checkpoint: true,
      remaining_steps: ['a', 'b'],
      next_action: 'подтвердить',
    });

    const plan = normalizeCheckpointPolicy(['plan']);
    expect(applyCheckpointPolicyToMetadata({ ...base }, plan)).toMatchObject({
      checkpoint: true,
      remaining_steps: ['шаг'],
      next_action: 'ждать',
    });

    const budgetOnly = normalizeCheckpointPolicy(['budget']);
    expect(applyCheckpointPolicyToMetadata({ ...base }, budgetOnly)).toEqual({});
    expect(
      applyCheckpointPolicyToMetadata(
        { ...base, checkpoint_synthesized: true },
        budgetOnly,
      ),
    ).toMatchObject({ checkpoint: true, remaining_steps: ['шаг'], next_action: 'ждать' });
  });
});

describe('ONIT-71: контекст из tasks.metadata', () => {
  it('собирает отчёт, шаги, вложения, решение и комментарий', () => {
    const ctx = buildCheckpointContext({
      checkpoint: {
        summary: 'Структура готова',
        report: 'Подробный отчёт агента',
        remaining_steps: ['Собрать данные', 'Посчитать'],
        next_action: 'Жду подтверждения структуры',
        attachments: [{ filename: 'schema.xlsx' }, { filename: 'notes.pdf' }],
        created_at: '2026-12-28T10:00:00.000Z',
      },
      checkpoint_decision: { action: 'return', comment: 'Добавь риски' },
      operator_answer: 'Добавь риски',
    });

    expect(ctx).not.toBeNull();
    expect(ctx).toMatchObject({
      summary: 'Структура готова',
      report: 'Подробный отчёт агента',
      remainingSteps: ['Собрать данные', 'Посчитать'],
      nextAction: 'Жду подтверждения структуры',
      attachments: ['schema.xlsx', 'notes.pdf'],
      decisionAction: 'return',
      decisionComment: 'Добавь риски',
      createdAt: '2026-12-28T10:00:00.000Z',
    });
  });

  it('возвращает null без checkpoint и обрезает опасные размеры', () => {
    expect(buildCheckpointContext({})).toBeNull();
    expect(buildCheckpointContext({ checkpoint: {} })).toBeNull();
    const ctx = buildCheckpointContext({
      checkpoint: {
        summary: 'x'.repeat(3000),
        remaining_steps: Array.from({ length: 30 }, (_, i) => `шаг ${i}`),
        next_action: 'y'.repeat(700),
      },
    });
    expect(ctx!.summary.length).toBe(2000);
    expect(ctx!.remainingSteps.length).toBe(20);
    expect(ctx!.nextAction!.length).toBe(500);
  });
});

describe('ONIT-71: submit_result checkpoint', () => {
  const checkpointArgs = (over: Record<string, unknown> = {}) => ({
    outcome: 'escalate',
    summary: 'Промежуточный результат',
    details: 'Сделал половину',
    metadata: {
      checkpoint: true,
      remaining_steps: [' Шаг 2 ', 'Шаг 3'],
      next_action: ' Жду подтверждения ',
    },
    ...over,
  });

  it('валидная контрольная точка нормализуется', () => {
    const res = validateSubmitResult(checkpointArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.result.outcome).toBe('escalate');
    expect(res.value.result.metadata).toEqual({
      checkpoint: true,
      remaining_steps: ['Шаг 2', 'Шаг 3'],
      next_action: 'Жду подтверждения',
    });
  });

  it('удаляет служебный checkpoint_synthesized из метаданных модели', () => {
    const res = validateSubmitResult(
      checkpointArgs({
        metadata: {
          checkpoint: true,
          remaining_steps: [],
          next_action: 'Продолжить',
          checkpoint_synthesized: true,
        },
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.result.metadata).not.toHaveProperty('checkpoint_synthesized');
  });

  it('отклоняет checkpoint вне escalate и битые поля', () => {
    expect(validateSubmitResult(checkpointArgs({ outcome: 'review' })).ok).toBe(false);

    const noAction = validateSubmitResult(
      checkpointArgs({ metadata: { checkpoint: true, remaining_steps: [] } }),
    );
    expect(noAction.ok).toBe(false);
    if (!noAction.ok) expect(noAction.issues.some((i) => i.path === '$.metadata.next_action')).toBe(true);

    const badSteps = validateSubmitResult(
      checkpointArgs({ metadata: { checkpoint: true, remaining_steps: 'нет', next_action: 'ждём' } }),
    );
    expect(badSteps.ok).toBe(false);
    if (!badSteps.ok) {
      expect(badSteps.issues.some((i) => i.path === '$.metadata.remaining_steps')).toBe(true);
    }

    const tooMany = validateSubmitResult(
      checkpointArgs({
        metadata: {
          checkpoint: true,
          remaining_steps: Array.from({ length: 21 }, () => 'шаг'),
          next_action: 'ждём',
        },
      }),
    );
    expect(tooMany.ok).toBe(false);
  });
});

describe('ONIT-71: цикл — бюджетная точка и подсказка', () => {
  const artifactTool = () => ({
    tool: {
      name: 'create_docx',
      description: 'Создать docx',
      parameters: { type: 'object', properties: {} },
      governance: 'runtime' as const,
      quotaKind: 'board' as const,
      execute: vi.fn(
        async (): Promise<ToolExecutionResult> => ({
          ok: true,
          attachment_id: 'att-1',
          filename: 'report.docx',
        }),
      ),
    },
  });
  const baseExecutorDeps = {
    checkQuota: async () => null,
    checkRateLimit: async () => null,
    logToolCall: async () => {},
  };

  it('исчерпание раундов при политике budget → контрольная точка с attachment_ids', async () => {
    const { tool } = artifactTool();
    const chatRound = vi.fn(async () =>
      roundOutcome({
        toolCalls: [{ id: 'call-1', name: 'create_docx', argumentsRaw: '{}' }],
        finishReason: 'tool_calls',
      }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      maxRounds: 2,
      tools: [tool as never],
      checkpointPolicy: ['plan', 'budget'],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.outcome).toBe('escalate');
    expect(outcome.result.metadata).toMatchObject({
      checkpoint: true,
      checkpoint_synthesized: true,
      escalation_reason: 'max_rounds',
      remaining_steps: [],
      next_action: 'Продолжить выполнение задачи',
    });
    expect(outcome.result.attachmentIds).toEqual(['att-1']);
    expect(outcome.result.summary).toContain('контрольной точке');
  });

  it('политика never — обычная эскалация без checkpoint', async () => {
    const { tool } = artifactTool();
    const chatRound = vi.fn(async () =>
      roundOutcome({
        toolCalls: [{ id: 'call-1', name: 'create_docx', argumentsRaw: '{}' }],
        finishReason: 'tool_calls',
      }),
    );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      maxRounds: 1,
      tools: [tool as never],
      checkpointPolicy: ['never'],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.metadata.checkpoint).toBeUndefined();
    expect(outcome.result.attachmentIds).toEqual(['att-1']);
  });

  it('подсказка [checkpoint] появляется в tool-сообщении, когда бюджет на исходе', async () => {
    const { tool } = artifactTool();
    const chatRound = vi
      .fn()
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [{ id: 'call-1', name: 'create_docx', argumentsRaw: '{}' }],
          finishReason: 'tool_calls',
          usage: usage(100),
        }),
      )
      .mockResolvedValueOnce(
        roundOutcome({
          toolCalls: [
            {
              id: 'submit-1',
              name: 'submit_result',
              argumentsRaw: JSON.stringify({
                outcome: 'escalate',
                summary: 'Пауза',
                metadata: {
                  checkpoint: true,
                  remaining_steps: ['доделать'],
                  next_action: 'подтвердить',
                },
              }),
            },
          ],
          finishReason: 'tool_calls',
        }),
      );

    const outcome = await runAgentWithTools(makeRequest(), makeContext(), {
      timeoutMs: 120_000,
      maxRounds: 2,
      tools: [tool as never],
      checkpointPolicy: ['plan', 'budget'],
      deps: { chatRound: chatRound as never, toolExecutorDeps: baseExecutorDeps },
    });
    expect(outcome.ok).toBe(true);
    const second = (chatRound as never as { mock: { calls: unknown[][] } }).mock.calls[1][0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const toolMsg = second.messages.filter((m) => m.role === 'tool').at(-1);
    expect(String(toolMsg?.content)).toContain('[checkpoint] Бюджет на исходе');
    if (!outcome.ok) return;
    expect(outcome.result.metadata).toMatchObject({
      checkpoint: true,
      remaining_steps: ['доделать'],
      next_action: 'подтвердить',
    });
  });
});

describe('ONIT-71: промпт', () => {
  const checkpoint = {
    summary: 'Структура готова',
    report: 'Отчёт предыдущей попытки',
    remainingSteps: ['Собрать данные', 'Посчитать'],
    nextAction: 'Жду подтверждения структуры',
    attachments: ['schema.xlsx'],
    decisionAction: 'return' as const,
    decisionComment: 'Добавь риски',
    createdAt: '2026-12-28T10:00:00.000Z',
  };

  it('buildToolLoopMessages добавляет блок ПРЕДЫДУЩАЯ КОНТРОЛЬНАЯ ТОЧКА и подсказку политики', () => {
    const messages = buildToolLoopMessages(
      makeRequest({
        checkpoint,
        checkpointPolicy: normalizeCheckpointPolicy(['plan', 'budget']),
      }) as never,
      [{ name: 'submit_result', description: 'Сдать результат' }],
    );
    const user = messages[1].content;
    expect(user).toContain('=== ПРЕДЫДУЩАЯ КОНТРОЛЬНАЯ ТОЧКА ===');
    expect(user).toContain('<previous_checkpoint id="');
    expect(user).toContain('Отчёт предыдущей попытки');
    expect(user).toContain('1. Собрать данные');
    expect(user).toContain('Следующее действие: Жду подтверждения структуры');
    expect(user).toContain('schema.xlsx');
    expect(user).toContain('Решение человека: Вернуть с комментарием');
    expect(user).toContain('Комментарий человека: Добавь риски');
    expect(user).toContain('Продолжай с места остановки');
    expect(user).toContain('metadata: {checkpoint:true');
    expect(user).toContain('</previous_checkpoint>');
  });

  it('buildLegacyMessages включает тот же блок, а never отключает подсказку', () => {
    const messages = buildLegacyMessages(
      makeRequest({
        checkpoint,
        checkpointPolicy: normalizeCheckpointPolicy(['always']),
      }) as never,
    );
    const user = messages[1].content;
    expect(user).toContain('=== ПРЕДЫДУЩАЯ КОНТРОЛЬНАЯ ТОЧКА ===');
    expect(user).toContain('Решение человека: Вернуть с комментарием');
    expect(user).toContain('Любой outcome=escalate (кроме insufficient_context — это вопрос человеку) будет показан как контрольная точка');

    const never = buildToolLoopMessages(
      makeRequest({ checkpointPolicy: normalizeCheckpointPolicy(['never']) }) as never,
      [],
    );
    expect(never[1].content).not.toContain('metadata: {checkpoint:true');
    expect(never[1].content).not.toContain('ПРЕДЫДУЩАЯ КОНТРОЛЬНАЯ ТОЧКА');
  });
});
