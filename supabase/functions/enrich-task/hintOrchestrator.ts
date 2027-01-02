// supabase/functions/enrich-task/hintOrchestrator.ts
// Детерминированный селектор hint_options и hard override (light/no_evidence).
import {
  extractRefs,
  isEcho,
  isGrounded,
  normalizeHint,
  normalizeOptions,
  reasonsToNullReason,
  standaloneFail,
  type GroundingContext,
} from './hintOutput.ts';
import type { EvidenceCard } from './hintContext.ts';

export interface EvaluateHintInput {
  strategy: string;
  cards: EvidenceCard[];
  rawOptions: unknown;
  title: string;
  description: string | null;
  topicWords: Set<string>;
  contextText: string;
  currentHint?: string | null;
  currentEvidenceHash?: string | null;
  evidenceHash?: string | null;
}

export interface HintSelection {
  ai_hint: string | null;
  hint_sources: Array<Record<string, unknown>>;
  hint_evidence_card: string | null;
  option_fallback: boolean;
  hint_options_count: number;
  hint_truncated: boolean;
  hint_null_reason: string | null;
  unchanged: boolean;
  metrics: {
    grounding_fail: number;
    echo_reject: number;
    standalone_fail: number;
    rejected_empty: number;
    rejected_evidence: number;
    rejected_length: number;
  };
}

function emptyMetrics() {
  return { grounding_fail: 0, echo_reject: 0, standalone_fail: 0, rejected_empty: 0, rejected_evidence: 0, rejected_length: 0 };
}

function nullResult(reason: string, count: number, metrics: HintSelection['metrics']): HintSelection {
  return {
    ai_hint: null,
    hint_sources: [],
    hint_evidence_card: null,
    option_fallback: false,
    hint_options_count: count,
    hint_truncated: false,
    hint_null_reason: reason,
    unchanged: false,
    metrics,
  };
}

/**
 * Duplicate-гейт сервера (§3.11): anomaly.duplicate разрешён только если среди
 * переданных карточек есть related с dup_candidate=true; stale в v1 — всегда null.
 */
export function gateAnomaly<T extends { type: string }>(
  anomaly: T | null | undefined,
  cards: EvidenceCard[],
): T | null {
  if (!anomaly) return null;
  if (anomaly.type === 'stale') return null;
  if (anomaly.type === 'duplicate') {
    const hasDup = cards.some((c) => c.kind === 'related' && c.facts.dup_candidate === true);
    if (!hasDup) return null;
  }
  return anomaly;
}

export function evaluateHintOptions(input: EvaluateHintInput): HintSelection {
  const metrics = emptyMetrics();
  if (input.strategy === 'light') return nullResult('light', 0, metrics);
  if (!input.cards || input.cards.length === 0) return nullResult('no_evidence', 0, metrics);

  const cardMap = new Map(input.cards.map((c) => [c.card_id, c]));
  const opts = normalizeOptions(input.rawOptions).slice(0, 2);
  if (opts.length === 0) return nullResult('model_null', 0, metrics);

  const refs = extractRefs(input.contextText);
  const grounding: GroundingContext = { allowedIds: new Set(refs.ids), numbers: refs.numbers };
  const reasons: string[] = [];

  for (let i = 0; i < opts.length; i++) {
    const opt = opts[i];
    const card = opt.evidence ? cardMap.get(opt.evidence) : undefined;
    if (!card) {
      metrics.rejected_evidence++;
      reasons.push('rejected_evidence');
      continue;
    }
    const raw = String(opt.text ?? '').trim();
    if (!raw) {
      metrics.rejected_empty++;
      reasons.push('rejected_empty');
      continue;
    }
    const normalized = normalizeHint(raw);
    if (!normalized.hint) {
      metrics.rejected_length++;
      reasons.push('rejected_length');
      continue;
    }
    const h = normalized.hint;
    if (standaloneFail(h, input.topicWords)) {
      metrics.standalone_fail++;
      reasons.push('rejected_standalone');
      continue;
    }
    if (isEcho(h, input.title, input.description)) {
      metrics.echo_reject++;
      reasons.push('rejected_echo');
      continue;
    }
    if (!isGrounded(h, grounding)) {
      metrics.grounding_fail++;
      reasons.push('rejected_grounding');
      continue;
    }
    const unchanged = Boolean(
      input.currentHint === h &&
      input.currentEvidenceHash != null &&
      input.evidenceHash != null &&
      input.currentEvidenceHash === input.evidenceHash,
    );
    return {
      ai_hint: h,
      hint_sources: card.source ? [card.source] : [],
      hint_evidence_card: card.card_id,
      option_fallback: i > 0,
      hint_options_count: opts.length,
      hint_truncated: normalized.truncated,
      hint_null_reason: null,
      unchanged,
      metrics,
    };
  }
  return nullResult(reasonsToNullReason(reasons), opts.length, metrics);
}
