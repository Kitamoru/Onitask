// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/checkpointPolicy.ts
//
// ONIT-71: политика контрольных точек коннектора.
//   plan    — агент сам может сдать промежуточный результат (metadata.checkpoint);
//   budget  — при подходе к бюджету подсказка, при исчерпании — синтез точки;
//   always  — любая эскалация агента становится контрольной точкой;
//   never   — точки выключены и имеют приоритет над остальными токенами.
// По умолчанию — plan + budget. Модуль чистый (тестируется в vitest).

export const CHECKPOINT_POLICY_TOKENS = ['plan', 'budget', 'always', 'never'] as const;
export type CheckpointPolicyToken = (typeof CHECKPOINT_POLICY_TOKENS)[number];

export const DEFAULT_CHECKPOINT_POLICY: readonly CheckpointPolicyToken[] = ['plan', 'budget'];

export interface NormalizedCheckpointPolicy {
  tokens: CheckpointPolicyToken[];
  plan: boolean;
  budget: boolean;
  always: boolean;
  never: boolean;
  /** Модель может сама сдать точку (plan или always). */
  modelInitiated: boolean;
  /** Синтез/подсказка на бюджете (budget или always). */
  budgetSynthesis: boolean;
  /** Любой outcome=escalate превращается в контрольную точку (always). */
  promoteAllEscalations: boolean;
}

const VALID = new Set<string>(CHECKPOINT_POLICY_TOKENS);

function emptyPolicy(tokens: CheckpointPolicyToken[] = []): NormalizedCheckpointPolicy {
  return {
    tokens,
    plan: false,
    budget: false,
    always: false,
    never: false,
    modelInitiated: false,
    budgetSynthesis: false,
    promoteAllEscalations: false,
  };
}

function fromTokens(tokens: CheckpointPolicyToken[]): NormalizedCheckpointPolicy {
  const never = tokens.includes('never');
  if (never) return { ...emptyPolicy(['never']), never: true };
  const plan = tokens.includes('plan');
  const budget = tokens.includes('budget');
  const always = tokens.includes('always');
  return {
    tokens,
    plan,
    budget,
    always,
    never: false,
    modelInitiated: plan || always,
    budgetSynthesis: budget || always,
    promoteAllEscalations: always,
  };
}

export function normalizeCheckpointPolicy(raw: unknown): NormalizedCheckpointPolicy {
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    typeof (raw as NormalizedCheckpointPolicy).modelInitiated === 'boolean'
  ) {
    return raw as NormalizedCheckpointPolicy;
  }

  let tokens: string[] | null = null;
  if (Array.isArray(raw)) {
    tokens = raw.filter((v): v is string => typeof v === 'string');
  } else if (typeof raw === 'string') {
    tokens = raw.split(/[,\s]+/).filter(Boolean);
  }

  if (tokens === null) {
    return fromTokens([...DEFAULT_CHECKPOINT_POLICY]);
  }
  if (tokens.length === 0) {
    return emptyPolicy([]);
  }

  const normalized = tokens
    .map((token) => token.trim().toLowerCase())
    .filter((token): token is CheckpointPolicyToken => VALID.has(token));
  if (normalized.length === 0) {
    return fromTokens([...DEFAULT_CHECKPOINT_POLICY]);
  }
  const unique = Array.from(new Set(normalized));
  return fromTokens(unique);
}

/**
 * Применяет политику к metadata результата с outcome=escalate перед ops_terminal.
 *  • never — маркеры точки удаляются;
 *  • always — любая эскалация получает checkpoint=true и дефолтные поля;
 *  • plan/always — принятая моделью точка (прошедшая валидацию) сохраняется;
 *  • budget-only — синтезированная рантаймом точка сохраняется, чужая метка модели
 *    понижается до обычной эскалации.
 */
export function applyCheckpointPolicyToMetadata(
  metadata: Record<string, unknown> | null | undefined,
  policy: NormalizedCheckpointPolicy,
): Record<string, unknown> {
  const next: Record<string, unknown> =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? { ...(metadata as Record<string, unknown>) }
      : {};
  const synthesized = next.checkpoint_synthesized === true;
  delete next.checkpoint_synthesized;

  // Вопрос агенту (insufficient_context) — не контрольная точка, даже при
  // политике always: человек должен ответить, а не подтверждать продолжение.
  if (next.escalation_reason === 'insufficient_context') {
    delete next.checkpoint;
    delete next.remaining_steps;
    delete next.next_action;
    return next;
  }

  if (policy.never) {
    delete next.checkpoint;
    delete next.remaining_steps;
    delete next.next_action;
    return next;
  }

  const clampString = (value: unknown, max: number): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, max) : null;
  };
  const normalizeSteps = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const steps: string[] = [];
    let total = 0;
    for (const item of value) {
      const text = clampString(item, 500);
      if (!text) continue;
      if (steps.length >= 20 || total + text.length > 4000) break;
      steps.push(text);
      total += text.length;
    }
    return steps;
  };

  if (next.checkpoint === true) {
    const allowed = policy.modelInitiated || (policy.budgetSynthesis && synthesized);
    if (allowed) {
      next.remaining_steps = normalizeSteps(next.remaining_steps);
      next.next_action = clampString(next.next_action, 500) ?? 'Продолжить выполнение задачи';
      return next;
    }
    delete next.checkpoint;
    delete next.remaining_steps;
    delete next.next_action;
    return next;
  }

  if (policy.promoteAllEscalations) {
    next.checkpoint = true;
    next.remaining_steps = normalizeSteps(next.remaining_steps);
    next.next_action = clampString(next.next_action, 500) ?? 'Жду решения человека';
    return next;
  }

  delete next.checkpoint;
  delete next.remaining_steps;
  delete next.next_action;
  return next;
}
