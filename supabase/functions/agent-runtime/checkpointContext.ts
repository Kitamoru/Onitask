// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/checkpointContext.ts
//
// ONIT-71: контекст предыдущей контрольной точки строится из tasks.metadata
// без нового хранилища. Модуль чистый (тестируется в vitest).
//
// Ожидаемая форма tasks.metadata после ops_terminal:
//   checkpoint: { summary, report, remaining_steps, next_action,
//                 attachments: [{ filename, mime_type, size_bytes }],
//                 created_at, run_id, reason? }
//   checkpoint_decision: { action: continue|accept|return|stop, comment?, at? }
//   operator_answer: строка (дублирует комментарий человека для MCP-агентов)

export type CheckpointDecisionAction = 'continue' | 'accept' | 'return' | 'stop';

export interface CheckpointContext {
  summary: string;
  report: string | null;
  remainingSteps: string[];
  nextAction: string | null;
  attachments: string[];
  decisionAction: CheckpointDecisionAction | null;
  decisionComment: string | null;
  createdAt: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

const DECISIONS = new Set<CheckpointDecisionAction>(['continue', 'accept', 'return', 'stop']);

export function buildCheckpointContext(
  metadata: Record<string, unknown> | null | undefined,
): CheckpointContext | null {
  const meta = asRecord(metadata);
  if (!meta) return null;
  const checkpoint = asRecord(meta.checkpoint);
  if (!checkpoint) return null;

  const report = asTrimmed(checkpoint.report);
  const summary = asTrimmed(checkpoint.summary);
  if (!report && !summary) return null;

  const remainingSteps: string[] = [];
  if (Array.isArray(checkpoint.remaining_steps)) {
    let total = 0;
    for (const item of checkpoint.remaining_steps) {
      const text = asTrimmed(item);
      if (!text) continue;
      const clipped = text.slice(0, 500);
      if (remainingSteps.length >= 20 || total + clipped.length > 4000) break;
      remainingSteps.push(clipped);
      total += clipped.length;
    }
  }

  const attachments: string[] = [];
  if (Array.isArray(checkpoint.attachments)) {
    for (const item of checkpoint.attachments) {
      if (typeof item === 'string' && item.trim()) {
        attachments.push(item.trim().slice(0, 200));
      } else {
        const record = asRecord(item);
        const filename = asTrimmed(record?.filename);
        if (filename) attachments.push(filename.slice(0, 200));
      }
      if (attachments.length >= 20) break;
    }
  }

  const decision = asRecord(meta.checkpoint_decision);
  const rawAction = asTrimmed(decision?.action);
  const decisionAction =
    rawAction && DECISIONS.has(rawAction as CheckpointDecisionAction)
      ? (rawAction as CheckpointDecisionAction)
      : null;
  const decisionComment =
    asTrimmed(decision?.comment) ?? asTrimmed(meta.operator_answer);

  return {
    summary: (summary ?? report ?? '').slice(0, 2000),
    report: report ? report.slice(0, 2000) : null,
    remainingSteps,
    nextAction: asTrimmed(checkpoint.next_action)?.slice(0, 500) ?? null,
    attachments,
    decisionAction,
    decisionComment: decisionComment ? decisionComment.slice(0, 2000) : null,
    createdAt: asTrimmed(checkpoint.created_at),
  };
}
