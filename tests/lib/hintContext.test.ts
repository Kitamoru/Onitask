import { describe, expect, it } from 'vitest';
import {
  buildAudience,
  buildCommentCards,
  buildDocCards,
  buildHistoryCard,
  buildRelatedCards,
  buildSubtasksCard,
  buildTopicWords,
  selectComments,
  titleOverlap,
} from '../../supabase/functions/enrich-task/hintContext';

describe('hintContext: related merge/dup_candidate', () => {
  const semantic = [
    { task_id: 't1', full_id: 'ONIT-57', title: 'Сформировать график дежурств', description: 'длинное описание', column: 'backlog', similarity: 0.91, origin: 'semantic' as const },
    { task_id: 't2', full_id: 'ONIT-58', title: 'Поправить лендинг', column: 'backlog', similarity: 0.83, origin: 'semantic' as const },
  ];
  const lexical = [
    { task_id: 't1', full_id: 'ONIT-57', title: 'Сформировать график дежурств', description: 'длинное описание', column: 'backlog', similarity: 0.81, origin: 'lexical' as const },
  ];
  it('merge по task_id, lexical приоритетнее, dup_candidate', () => {
    const cards = buildRelatedCards(semantic, lexical, { taskTitle: 'График дежурств на праздники', excludeIds: new Set(['t2']) });
    expect(cards).toHaveLength(1);
    expect(cards[0].card_id).toBe('related:ONIT-57');
    expect(cards[0].facts.origin).toBe('lexical');
    expect(cards[0].facts.dup_candidate).toBe(true);
    expect(cards[0].facts.similarity).toBe(0.91);
    expect(cards[0].facts.title_similarity).toBe(0.81);
    expect((cards[0].source as any).kind).toBe('related_task');
    expect(cards[0].facts.snippet).toContain('длинное');
  });
  it('semantic dup_candidate только при sim>=0.90 и overlap>=0.55', () => {
    const cards = buildRelatedCards(
      [{ task_id: 'x', full_id: 'ONIT-9', title: 'Сформировать график дежурств', column: 'backlog', similarity: 0.92, origin: 'semantic' }],
      [],
      { taskTitle: 'Сформировать график дежурств на новогодние выплаты' },
    );
    expect(cards[0].facts.dup_candidate).toBe(true);
    expect(titleOverlap('aaa bbb ccc', 'aaa bbb ddd')).toBeCloseTo(0.5, 2);
    expect(titleOverlap('a b c', 'a b d')).toBe(0);
  });
});

describe('hintContext: топикальный гейт и minimal', () => {
  it('semantic ниже гейта остаётся контекстом (evidence=false), lexical — evidence', () => {
    const low = buildRelatedCards(
      [{ task_id: 'x', full_id: 'ONIT-9', title: 'Совсем другое название', column: 'backlog', similarity: 0.83, origin: 'semantic' }],
      [],
      { taskTitle: 'График дежурств на праздники', taskDescription: 'новогодние выплаты' },
    );
    expect(low).toHaveLength(1);
    expect(low[0].evidence).toBe(false);
    const lexical = buildRelatedCards(
      [],
      [{ task_id: 'y', full_id: 'ONIT-10', title: 'Поправить лендинг', column: 'backlog', similarity: 0.78, origin: 'lexical' }],
      { taskTitle: 'График дежурств' },
    );
    expect(lexical[0].evidence).toBe(true);
    expect(lexical[0].facts.dup_candidate).toBe(true);
  });
  it('minimal: без snippet, но с origin/title_overlap/title_similarity (§3.2/§3.4)', () => {
    const cards = buildRelatedCards(
      [{ task_id: 'x', full_id: 'ONIT-9', title: 'Сформировать график дежурств', description: 'длинное описание', column: 'backlog', similarity: 0.92, origin: 'semantic' }],
      [{ task_id: 'x', full_id: 'ONIT-9', title: 'Сформировать график дежурств', description: 'длинное описание', column: 'backlog', similarity: 0.81, origin: 'lexical' }],
      { taskTitle: 'Сформировать график дежурств', taskDescription: null, minimal: true, includeSnippet: false },
    );
    expect(cards[0].facts.snippet).toBeUndefined();
    expect(cards[0].facts.similarity).toBe(0.92);
    expect(cards[0].facts.origin).toBe('lexical');
    expect(cards[0].facts.title_similarity).toBe(0.81);
    expect(cards[0].facts.title_overlap).toBeCloseTo(1, 2);
    expect(cards[0].facts.dup_candidate).toBe(true);
  });
});

describe('hintContext: comments priority', () => {
  const base = { created_at: '2027-01-01T00:00:00Z', author_type: 'human', author_name: 'U', source: 'twa' };
  it('приоритет review -> человек -> агент -> свежесть; system fallback', () => {
    const comments = [
      { ...base, id: 'c1', body: 'просто коммент', created_at: '2027-01-01T01:00:00Z' },
      { ...base, id: 'c2', body: 'Где ключи?', created_at: '2027-01-01T02:00:00Z' },
      { ...base, id: 'c3', body: 'Вернул: формат', source: 'review', created_at: '2026-12-31T10:00:00Z' },
      { ...base, id: 'c4', body: 'Не могу войти, блокер', author_type: 'agent', source: 'mcp', created_at: '2027-01-01T03:00:00Z' },
      { ...base, id: 'c5', body: 'системное', source: 'system', created_at: '2027-01-01T04:00:00Z' },
    ];
    const picked = selectComments(comments, 3);
    expect(picked.map((c) => c.id)).toEqual(['c3', 'c2', 'c4']);
    expect(picked.map((c) => c.id)).not.toContain('c5');
    const cards = buildCommentCards(comments, 3);
    expect(cards.map((c) => c.card_id)).toEqual(['comment:1', 'comment:2', 'comment:3']);
    expect(cards[0].facts.text).toBe('Вернул: формат');
    expect((cards[0].source as any).comment_id).toBe('c3');
  });
});

describe('hintContext: прочие карточки', () => {
  it('history/subtasks/doc/audience/topicWords', () => {
    expect(buildHistoryCard(0, null)).toBeNull();
    expect((buildHistoryCard(2, 'формат') as any).facts.returns_from_review).toBe(2);
    const sub = buildSubtasksCard([{ id: 's', full_id: 'ONIT-1-SUB-1', title: 'API', column: 'backlog' }]);
    expect((sub as any).facts.items[0].full_id).toBe('ONIT-1-SUB-1');
    const docs = buildDocCards([{ chunk_id: 'ch1', document_id: 'd1', filename: 'a.md', section: 'S', content: 'text', score: 0.7 }]);
    expect(docs[0].card_id).toBe('doc:ch1');
    expect((docs[0].source as any).document_id).toBe('d1');
    expect(buildAudience('agent')).toBe('agent');
    expect(buildAudience(null)).toBe('unknown');
    const tw = buildTopicWords({ title: 'График дежурств', description: 'новогодние выплаты', relatedTitles: ['Сформировать график'] });
    expect(tw.has('график')).toBe(true);
    expect(tw.has('дежурств')).toBe(true);
  });
});
