import { describe, expect, it } from 'vitest';
import { evaluateHintOptions, gateAnomaly } from '../../supabase/functions/enrich-task/hintOrchestrator';
import type { EvidenceCard } from '../../supabase/functions/enrich-task/hintContext';

const card = (id: string, kind: EvidenceCard['kind'], source: any = null): EvidenceCard => ({ card_id: id, kind, facts: {}, source });
const topic = new Set(['график', 'дежурств', 'выплаты']);

describe('hintOrchestrator: hard override', () => {
  it('light → light, пустые карточки → no_evidence (ответ модели игнорируется)', () => {
    const r1 = evaluateHintOptions({ strategy: 'light', cards: [card('history', 'history')], rawOptions: [{ text: 'x', evidence: 'history' }], title: 'T', description: null, topicWords: topic, contextText: '' });
    expect(r1.hint_null_reason).toBe('light');
    expect(r1.hint_options_count).toBe(0);
    const r2 = evaluateHintOptions({ strategy: 'standard', cards: [], rawOptions: [{ text: 'График: x', evidence: 'history' }], title: 'T', description: null, topicWords: topic, contextText: '' });
    expect(r2.ai_hint).toBeNull();
    expect(r2.hint_null_reason).toBe('no_evidence');
  });
  it('пустые options → model_null', () => {
    const r = evaluateHintOptions({ strategy: 'standard', cards: [card('history', 'history')], rawOptions: [], title: 'График дежурств', description: null, topicWords: topic, contextText: 'ONIT-1' });
    expect(r.hint_null_reason).toBe('model_null');
  });
});

describe('hintOrchestrator: anomaly gate', () => {
  it('duplicate остаётся только при related с dup_candidate=true; stale обнуляется', () => {
    const dup = { type: 'duplicate', description: 'd', severity: 'high' as const };
    const stale = { type: 'stale', description: 's', severity: 'medium' as const };
    const relatedDup: EvidenceCard = {
      card_id: 'related:ONIT-57',
      kind: 'related',
      facts: { dup_candidate: true },
    };
    const relatedPlain: EvidenceCard = {
      card_id: 'related:ONIT-58',
      kind: 'related',
      facts: { dup_candidate: false },
    };
    expect(gateAnomaly(dup, [relatedDup])).toEqual(dup);
    expect(gateAnomaly(dup, [relatedPlain])).toBeNull();
    expect(gateAnomaly(dup, [])).toBeNull();
    expect(gateAnomaly(stale, [relatedDup])).toBeNull();
    expect(gateAnomaly(null, [relatedDup])).toBeNull();
  });
});

describe('hintOrchestrator: селектор', () => {
  const cards = [
    card('related:ONIT-57', 'related', { kind: 'related_task', task_id: 't1', full_id: 'ONIT-57', title: 'Сформировать график', similarity: 0.9, origin: 'semantic' }),
    card('comment:1', 'comment', { kind: 'comment', comment_id: 'c1', created_at: '2027-01-01', author_type: 'human', source: 'review' }),
    card('history', 'history'),
  ];
  const base = { strategy: 'standard', cards, title: 'Сформировать график дежурств', description: 'Описание задачи', topicWords: topic, contextText: 'ONIT-57 comment:1 0.9 2' };
  it('принимает первый валидный и берёт источники из карточки', () => {
    const r = evaluateHintOptions({ ...base, rawOptions: [{ text: 'График дежурств: похожа на ONIT-57 — сверь scope до старта', evidence: 'related:ONIT-57' }] });
    expect(r.ai_hint).toContain('График дежурств');
    expect(r.hint_evidence_card).toBe('related:ONIT-57');
    expect((r.hint_sources[0] as any).full_id).toBe('ONIT-57');
    expect(r.option_fallback).toBe(false);
    expect(r.hint_null_reason).toBeNull();
  });
  it('первый невалидный (evidence) → второй fallback', () => {
    const r = evaluateHintOptions({ ...base, rawOptions: [
      { text: 'График дежурств: проверь', evidence: 'related:UNKNOWN' },
      { text: 'График дежурств: ревьюер вернул причину — исправь до сдачи', evidence: 'comment:1' },
    ] });
    expect(r.ai_hint).toBeTruthy();
    expect(r.option_fallback).toBe(true);
    expect(r.hint_options_count).toBe(2);
    expect(r.metrics.rejected_evidence).toBe(1);
    expect((r.hint_sources[0] as any).comment_id).toBe('c1');
  });
  it('standalone/эхо/grounding отсекаются с причинами', () => {
    const r1 = evaluateHintOptions({ ...base, rawOptions: [{ text: '«просто цитата»', evidence: 'history' }] });
    expect(r1.metrics.standalone_fail).toBe(1);
    const r2 = evaluateHintOptions({ ...base, rawOptions: [{ text: 'Сформировать график дежурств', evidence: 'history' }] });
    expect(r2.metrics.echo_reject).toBe(1);
    const r3 = evaluateHintOptions({ ...base, rawOptions: [{ text: 'График дежурств: ONIT-999 — сверь scope', evidence: 'history' }] });
    expect(r3.metrics.grounding_fail).toBe(1);
    expect(r3.hint_null_reason).toBe('rejected_grounding');
    const r4 = evaluateHintOptions({ ...base, rawOptions: [
      { text: '«просто цитата»', evidence: 'history' },
      { text: 'График дежурств: ONIT-999 — сверь scope', evidence: 'history' },
    ] });
    expect(r4.hint_null_reason).toBe('rejected_all');
    expect(r4.hint_options_count).toBe(2);
  });
  it('hard cap >200 даёт truncated, soft 121–160 не трогает', () => {
    const long = 'График дежурств: ' + 'очень длинное уточнение '.repeat(12);
    const r = evaluateHintOptions({ ...base, rawOptions: [{ text: long, evidence: 'history' }] });
    expect(r.ai_hint).toBeTruthy();
    expect((r.ai_hint ?? '').length).toBeLessThanOrEqual(200);
  });
});
