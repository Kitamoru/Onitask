import type { AttentionItem, AttentionKind, AttentionUiAction } from '@/types/attention';
import { escalationReasonLabel } from '@/lib/escalations';

/**
 * Чистые подписи, теги и тексты строк очереди «Требует внимания».
 *
 * Набор действий считается здесь, а не берётся из `item.actions` сервера:
 * справочник видов шире того, что умеет API. Например, `waiting_agent`
 * объявляет действие `notify`, которого нет в `/api/attention/queue/action` —
 * кнопка, которая всегда отвечает 400, хуже отсутствующей.
 *
 * Тексты и цвета тегов — 1:1 с прототипом
 * docs/design/onitask-widget-dark-v11.html.
 */

export const ATTENTION_KIND_LABEL: Record<AttentionKind, string> = {
  question: 'Вопрос агента',
  decision: 'Нужно решение',
  checkpoint: 'Контрольная точка',
  failed: 'Не справился',
  unblocked: 'Блокер снят',
  review: 'Ревью',
  overload: 'Перегружен',
  waiting_agent: 'Ждёт агента',
  stopped: 'Остановлено',
};

/** Тон тега вида сигнала (прототип: .tag.amber / .red / .green / .cyan / .over). */
export type AttentionTagTone = 'amber' | 'red' | 'green' | 'cyan' | 'over';

export const ATTENTION_KIND_TONE: Record<AttentionKind, AttentionTagTone> = {
  question: 'amber',
  decision: 'amber',
  checkpoint: 'amber',
  failed: 'red',
  unblocked: 'green',
  review: 'cyan',
  overload: 'over',
  waiting_agent: 'amber',
  stopped: 'amber',
};

/** Цвета тега — значения из CSS прототипа. */
export const ATTENTION_TAG_STYLE: Record<
  AttentionTagTone,
  { color: string; background: string; borderColor: string }
> = {
  amber: {
    color: '#F59E0B',
    background: 'rgba(245, 158, 11, 0.2)',
    borderColor: '#F59E0B',
  },
  red: {
    color: '#EF4444',
    background: 'rgba(239, 68, 68, 0.16)',
    borderColor: '#EF4444',
  },
  green: {
    color: '#22C573',
    background: 'rgba(34, 197, 115, 0.16)',
    borderColor: '#22C573',
  },
  cyan: {
    color: '#22D3EE',
    background: 'rgba(34, 211, 238, 0.2)',
    borderColor: '#22D3EE',
  },
  over: {
    color: '#0A0A0A',
    background: '#F59E0B',
    borderColor: '#F59E0B',
  },
};

export const ATTENTION_ACTION_LABEL: Record<AttentionUiAction, string> = {
  open: 'Открыть задачу',
  retry: 'Попробовать снова',
  answer: 'Ответить',
  checkpoint: 'Промежуточный итог',
  handoff: 'Передать человеку',
  return_to_work: 'Вернуть в работу',
  reassign: 'Переназначить',
  review: 'Принять решение',
  snooze: 'Отложить до завтра',
  unsnooze: 'Вернуть в очередь',
  release_task: 'Снять задачу с агента',
  resume: 'Продолжить',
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
    case 'question':
      // Вопрос агента (insufficient_context): ответ текстом.
      if (item.task_id) actions.push('answer');
      break;
    case 'checkpoint':
      // ONIT-71: карточка оператора с четырьмя действиями контрольной точки.
      if (item.task_id) actions.push('checkpoint');
      break;
    case 'failed':
      // Агент не справился: задачу можно попробовать снова или снять с него
      // (исполнитель пустой, сигнал закрывается). Без задачи снимать нечего.
      if (item.task_id) actions.push('retry', 'release_task');
      break;
    case 'unblocked':
      actions.push('return_to_work');
      break;
    case 'overload':
      actions.push('reassign');
      break;
    case 'review':
      // Ревью-решение по сдаче — отдельный поступок (approve / fix).
      if (item.task_id) actions.push('review');
      break;
    case 'stopped':
      // Остановленную задачу можно продолжить (на доступном агенте) или
      // снять с очереди; без задачи продолжать нечего.
      if (item.task_id) actions.push('resume', 'release_task');
      break;
    default:
      // question / waiting_agent — только переход в задачу.
      break;
  }

  return actions;
}

/**
 * Цель для API эскалации: запрос всегда идёт по UUID задачи (task_id),
 * а full_id («ONIT-121») — только для отображения в тосте.
 */
export function attentionEscalationTarget(
  item: Pick<AttentionItem, 'task_id' | 'full_id'>,
): { taskId: string; displayId: string } | null {
  if (!item.task_id) return null;
  return { taskId: item.task_id, displayId: item.full_id ?? item.task_id };
}

/**
 * Возраст пункта в человекочитаемом виде (прототип: ageText).
 * `null` — возраста нет (перегрузка: вьюха не отдаёт время) —
 * строку показывать не нужно.
 */
export function formatAttentionAge(ageHours: number | null): string | null {
  if (ageHours === null || !Number.isFinite(ageHours) || ageHours < 0) return null;
  const s = Math.floor(ageHours);
  if (s < 1) return 'меньше часа';
  if (s < 24) return `${s} ч`;
  const days = Math.floor(s / 24);
  const rest = s % 24;
  return rest > 0 ? `${days} д ${rest} ч` : `${days} д`;
}

/** Склонение: 1 пункт / 2 пункта / 5 пунктов. */
export function attentionItemsLabel(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'пункт';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'пункта';
  return 'пунктов';
}

/** Нагрузка «3 / 3» → «3 из 3» (как в прототипе). */
function loadText(meta: string | null): string {
  if (!meta) return '—';
  return meta.replace(' / ', ' из ');
}

/** Заголовок строки очереди (прототип: перегрузка — «X перегружен: …»). */
export function attentionItemTitle(item: AttentionItem): string {
  if (item.kind === 'overload') {
    return `${item.title} перегружен: когнитивная нагрузка ${loadText(item.meta)}`;
  }
  return item.title;
}

export interface AttentionRowText {
  /** Крупная строка в раскрытой строке (прототип .l1). */
  l1: string;
  /** Мелкая подпись под ней (прототип .l2). */
  l2?: string;
  /** Подсказка в рамке (прототип .hint). */
  hint?: string;
}

/** Тексты раскрытой строки — по виду сигнала (прототип, .lines / .hint). */
export function attentionRowText(item: AttentionItem): AttentionRowText {
  switch (item.kind) {
    case 'overload':
      return {
        l1: `Когнитивная нагрузка ${loadText(item.meta)}`,
        l2: 'Новые назначения лучше отдать другим',
      };
    case 'review':
      return {
        l1: item.assignee_name
          ? `Сдача на проверке · исполнитель: ${item.assignee_name}`
          : 'Сдача на проверке',
      };
    case 'unblocked':
      return {
        l1: item.agent_name
          ? `◆ Агент «${item.agent_name}» остановлен: блокер снят`
          : '◆ Блокер снят',
        l2: 'Задачу можно вернуть в работу',
      };
    case 'checkpoint':
      return {
        l1: item.agent_name
          ? `◆ Агент «${item.agent_name}» ждёт подтверждения промежуточного результата`
          : '◆ Агент ждёт подтверждения промежуточного результата',
        l2: 'Промежуточный итог — продолжить?',
      };
    case 'waiting_agent':
      return {
        l1: item.agent_name
          ? `◆ Агент «${item.agent_name}» не забрал задачу`
          : '◆ Агент не забрал задачу',
        l2: item.meta ?? undefined,
      };
    case 'failed':
      return {
        l1: item.agent_name
          ? `◆ Агент «${item.agent_name}» не справился`
          : '◆ Агент не справился',
        l2: 'Задачу можно попробовать снова',
        hint: item.meta ?? undefined,
      };
    case 'stopped':
      return {
        l1: item.agent_name
          ? `◆ Задача остановлена · агент «${item.agent_name}»`
          : '◆ Задача остановлена',
        l2: 'Задачу можно продолжить или снять',
        hint: item.meta ?? undefined,
      };
    case 'question':
      return {
        l1: item.agent_name
          ? `◆ Агент «${item.agent_name}» задаёт вопрос`
          : '◆ Агент задаёт вопрос',
        l2: 'Ответьте агенту, чтобы он продолжил',
        hint: item.meta
          ? `Причина: ${escalationReasonLabel(item.meta).toLocaleLowerCase('ru-RU')}`
          : undefined,
      };
    default:
      // decision
      return {
        l1: item.agent_name
          ? `◆ Агент «${item.agent_name}» ждёт вашего решения`
          : '◆ Агент ждёт вашего решения',
        // Прототип приводит причину к нижнему регистру — так она читается
        // как продолжение фразы «◆ Агент ждёт вашего решения».
        l2: item.meta
          ? `Причина: ${escalationReasonLabel(item.meta).toLocaleLowerCase('ru-RU')}`
          : undefined,
      };
  }
}
