import { describe, expect, it } from 'vitest';
import {
  ATTENTION_KIND_LABEL,
  ATTENTION_KIND_TONE,
  attentionItemActions,
  attentionItemTitle,
  attentionItemsLabel,
  attentionRowText,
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

  it('контрольная точка: открыть и показать карточку оператора', () => {
    expect(attentionItemActions(makeItem({ kind: 'checkpoint' }))).toEqual([
      'open',
      'checkpoint',
    ]);
  });

  it('упавший запуск без задачи: действий нет', () => {
    expect(attentionItemActions(makeItem({ kind: 'failed', task_id: null }))).toEqual([]);
  });

  it('ревью: переход в задачу и ревью-решение', () => {
    expect(attentionItemActions(makeItem({ kind: 'review' }))).toEqual([
      'open',
      'review',
    ]);
  });

  it('остановлено: открыть, продолжить и снять задачу', () => {
    expect(attentionItemActions(makeItem({ kind: 'stopped' }))).toEqual([
      'open',
      'resume',
      'release_task',
    ]);
  });

  it('остановлено без доступных агентов: «Продолжить» остаётся (кнопка неактивна в UI)', () => {
    expect(
      attentionItemActions(makeItem({ kind: 'stopped', resume_available: false })),
    ).toEqual(['open', 'resume', 'release_task']);
  });
});

describe('formatAttentionAge', () => {
  it('возраста нет — строки нет', () => {
    expect(formatAttentionAge(null)).toBeNull();
  });

  it('округляет вниз до часов и дней', () => {
    expect(formatAttentionAge(0.4)).toBe('меньше часа');
    expect(formatAttentionAge(5.9)).toBe('5 ч');
    expect(formatAttentionAge(50)).toBe('2 д 2 ч');
    expect(formatAttentionAge(48)).toBe('2 д');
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
      'checkpoint',
      'failed',
      'unblocked',
      'review',
      'overload',
      'waiting_agent',
      'stopped',
    ];
    for (const kind of kinds) {
      expect(ATTENTION_KIND_LABEL[kind]).toBeTruthy();
      expect(ATTENTION_KIND_TONE[kind]).toBeTruthy();
    }
  });
});

/** Тексты строк очереди — по прототипу v11 (docs/design/onitask-widget-dark-v11.html). */
describe('тексты строк очереди', () => {
  it('эскалация: агент ждёт решения, причина читается по-русски', () => {
    const text = attentionRowText(
      makeItem({
        kind: 'decision',
        meta: 'insufficient_context',
        agent_name: 'Cursor',
      }),
    );
    expect(text.l1).toBe('◆ Агент «Cursor» ждёт вашего решения');
    expect(text.l2).toBe('Причина: не хватает информации, чтобы продолжить');
  });

  it('ревью: видно исполнителя сдачи', () => {
    const text = attentionRowText(
      makeItem({ kind: 'review', assignee_name: 'Марина' }),
    );
    expect(text.l1).toBe('Сдача на проверке · исполнитель: Марина');
  });

  it('перегрузка: нагрузка читается как «3 из 3»', () => {
    const item = makeItem({
      kind: 'overload',
      title: 'Булат',
      meta: '3 / 3',
      assignee_name: 'Булат',
      task_id: null,
    });
    expect(attentionRowText(item).l1).toBe('Когнитивная нагрузка 3 из 3');
    expect(attentionItemTitle(item)).toBe(
      'Булат перегружен: когнитивная нагрузка 3 из 3',
    );
  });

  it('контрольная точка: строка зовёт подтвердить промежуточный результат', () => {
    const text = attentionRowText(
      makeItem({ kind: 'checkpoint', agent_name: 'Onitask' }),
    );
    expect(text.l1).toBe('◆ Агент «Onitask» ждёт подтверждения промежуточного результата');
    expect(text.l2).toBe('Промежуточный итог — продолжить?');
  });

  it('упавший запуск: текст ошибки уходит в подсказку', () => {
    const text = attentionRowText(
      makeItem({ kind: 'failed', meta: 'Пустой ответ' }),
    );
    expect(text.hint).toBe('Пустой ответ');
  });

  it('остановлено: строка и причина/кто остановил в подсказке', () => {
    const text = attentionRowText(
      makeItem({
        kind: 'stopped',
        agent_name: 'Onitask',
        meta: 'Причина: стоп · Остановил: Вадим',
      }),
    );
    expect(text.l1).toBe('◆ Задача остановлена · агент «Onitask»');
    expect(text.l2).toBe('Задачу можно продолжить или снять');
    expect(text.hint).toBe('Причина: стоп · Остановил: Вадим');
  });
});
