import { describe, expect, it } from 'vitest';
import {
  ATTENTION_KIND_LABEL,
  attentionItemActions,
  attentionItemsLabel,
  formatAttentionAge,
} from '@/lib/attention';
import type { AttentionItem, AttentionKind } from '@/types/attention';

function makeItem(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: 'review:task-1',
    kind: 'review',
    ref_id: 'task-1',
    task_id: 'task-1',
    workspace_id: 'ws-1',
    title: 'Задача',
    meta: null,
    waiting_for: 'human',
    age_hours: 1,
    actions: [],
    ...overrides,
  };
}

describe('attentionItemActions', () => {
  it('не предлагает действий, которых нет у API', () => {
    // waiting_agent объявляет серверное действие notify, но роут его не умеет —
    // кнопка, всегда отвечающая 400, хуже отсутствующей.
    const actions = attentionItemActions(makeItem({ kind: 'waiting_agent' }));
    expect(actions).toEqual(['open']);
  });

  it('перегрузка: переназначение без перехода в задачу', () => {
    const actions = attentionItemActions(
      makeItem({ kind: 'overload', ref_id: 'worker-1', task_id: null }),
    );
    expect(actions).toEqual(['reassign']);
  });

  it('блокер снят: открыть и вернуть в работу', () => {
    expect(attentionItemActions(makeItem({ kind: 'unblocked' }))).toEqual([
      'open',
      'return_to_work',
    ]);
  });

  it('эскалация: ответ и передача идут через задачу', () => {
    expect(attentionItemActions(makeItem({ kind: 'decision' }))).toEqual([
      'open',
      'answer',
      'handoff',
    ]);
  });

  it('упавший запуск без задачи: действий нет', () => {
    expect(attentionItemActions(makeItem({ kind: 'failed', task_id: null }))).toEqual([]);
  });

  it('ревью: только переход в задачу', () => {
    expect(attentionItemActions(makeItem({ kind: 'review' }))).toEqual(['open']);
  });
});

describe('formatAttentionAge', () => {
  it('возраста нет — строки нет', () => {
    expect(formatAttentionAge(null)).toBeNull();
  });

  it('округляет вниз до часов и дней', () => {
    expect(formatAttentionAge(0.4)).toBe('меньше часа');
    expect(formatAttentionAge(5.9)).toBe('5 ч');
    expect(formatAttentionAge(50)).toBe('2 дн');
  });
});

describe('attentionItemsLabel', () => {
  it('склоняет по-русски', () => {
    expect(attentionItemsLabel(1)).toBe('пункт');
    expect(attentionItemsLabel(3)).toBe('пункта');
    expect(attentionItemsLabel(5)).toBe('пунктов');
    expect(attentionItemsLabel(11)).toBe('пунктов');
    expect(attentionItemsLabel(21)).toBe('пункт');
  });
});

describe('ATTENTION_KIND_LABEL', () => {
  it('подписан каждый вид справочника', () => {
    const kinds: AttentionKind[] = [
      'question',
      'decision',
      'failed',
      'unblocked',
      'review',
      'overload',
      'waiting_agent',
    ];
    for (const kind of kinds) {
      expect(ATTENTION_KIND_LABEL[kind]).toBeTruthy();
    }
  });
});
