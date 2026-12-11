import type { AttentionItem, AttentionKind, AttentionUiAction } from '@/types/attention';

/**
 * Чистые подписи и набор действий для пункта очереди «Требует внимания».
 *
 * Набор действий считается здесь, а не берётся из `item.actions` сервера:
 * справочник видов шире того, что умеет API. Например, `waiting_agent`
 * объявляет действие `notify`, которого нет в `/api/attention/queue/action` —
 * кнопка, которая всегда отвечает 400, хуже отсутствующей.
 */

export const ATTENTION_KIND_LABEL: Record<AttentionKind, string> = {
  question: 'Вопрос агента',
  decision: 'Ждёт решения',
  failed: 'Запуск упал',
  unblocked: 'Блокер снят',
  review: 'На ревью',
  overload: 'Перегрузка',
  waiting_agent: 'Ждёт агента',
};

export const ATTENTION_ACTION_LABEL: Record<AttentionUiAction, string> = {
  open: 'Открыть задачу',
  retry: 'Попробовать снова',
  answer: 'Ответить агенту',
  handoff: 'Передать человеку',
  return_to_work: 'Вернуть в работу',
  reassign: 'Переназначить',
};

/**
 * Действия, которые клиент действительно может выполнить над пунктом.
 * Порядок фиксирован: сначала «открыть», затем действия по виду.
 */
export function attentionItemActions(item: AttentionItem): AttentionUiAction[] {
  const actions: AttentionUiAction[] = [];
  if (item.task_id) actions.push('open');

  switch (item.kind) {
    case 'decision':
      // Эскалация висит на задаче: ответ и передача идут через её id.
      if (item.task_id) actions.push('answer', 'handoff');
      break;
    case 'failed':
      if (item.task_id) actions.push('retry');
      break;
    case 'unblocked':
      actions.push('return_to_work');
      break;
    case 'overload':
      actions.push('reassign');
      break;
    default:
      // review / waiting_agent / question — только переход в задачу.
      break;
  }

  return actions;
}

/**
 * Возраст пункта в человекочитаемом виде. `null` — возраста нет
 * (перегрузка: вьюха не отдаёт время) — строку показывать не нужно.
 */
export function formatAttentionAge(ageHours: number | null): string | null {
  if (ageHours === null || !Number.isFinite(ageHours) || ageHours < 0) return null;
  if (ageHours < 1) return 'меньше часа';
  if (ageHours < 24) return `${Math.floor(ageHours)} ч`;
  const days = Math.floor(ageHours / 24);
  return `${days} дн`;
}

/** Склонение: 1 пункт / 2 пункта / 5 пунктов. */
export function attentionItemsLabel(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'пункт';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'пункта';
  return 'пунктов';
}
