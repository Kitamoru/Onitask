'use client';

import { useQuery } from '@tanstack/react-query';
import { getAttentionQueue } from '@/lib/api/attention';
import {
  ATTENTION_COUNTERS_STALE_MS,
  attentionCountersQueryKey,
} from '@/lib/api/attentionQuery';
import { attentionItemsLabel } from '@/lib/attention';

export interface AttentionWidgetProps {
  scope: 'workspace' | 'all';
  /** Обязателен при scope='workspace' — активная доска. */
  workspaceId?: string;
  onOpen: () => void;
}

/**
 * Виджет «Требует внимания» — единственная точка входа в очередь на обоих
 * экранах (ADR-2026-12-11 · RISK-00). Счётчик приходит с сервера: клиент
 * ничего не считает сам.
 *
 * Визуальная структура — 1:1 с прототипом
 * docs/design/onitask-widget-dark-v11.html (renderCard):
 *   · акцентная вертикальная линия слева (2×18, радиус 999);
 *   · заголовок 17px/medium основным текстом;
 *   · счётчик справа: контурный 0 либо залитый акцентом;
 *   · подпись «Сигналы по …» 14px основным текстом.
 *
 * Пустого состояния нет: при счётчике 0 подпись «Сигналы по …» и сам счётчик
 * уже всё говорят, а лишняя строка «Ничего не ждёт вашего решения» только
 * занимала место (2026-12-13).
 *
 * Запрос лёгкий: limit=1, нужны только счётчики (они считаются до нарезки).
 */
export function AttentionWidget({ scope, workspaceId, onOpen }: AttentionWidgetProps) {
  const enabled = scope === 'all' || Boolean(workspaceId);
  const query = useQuery({
    // Отдельный ключ: шторка использует useInfiniteQuery с тем же scope, и общий
    // ключ столкнул бы две разные формы данных в одном кеше.
    queryKey: attentionCountersQueryKey(scope, workspaceId),
    queryFn: () => getAttentionQueue({ scope, workspaceId, filter: 'all', limit: 1 }),
    enabled,
    // Тот же срок свежести, что у префетча: иначе виджет считал бы данные
    // устаревшими и делал второй запрос на каждое открытие приложения.
    staleTime: ATTENTION_COUNTERS_STALE_MS,
  });

  const total = query.data?.counters.all ?? 0;
  const isPending = query.isPending && !query.data;

  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={!enabled}
      aria-label={`Требует внимания: ${total} ${attentionItemsLabel(total)}`}
      className="block w-full border-0 bg-transparent p-0 text-left text-text disabled:cursor-default"
    >
      {/* Заголовок + счётчик (прототип .sec) */}
      <span className="flex items-center justify-between gap-2.5">
        <span className="flex items-center gap-2.5">
          {/* Акцентная вертикальная линия слева, как в прототипе (.bar) */}
          <span className="h-[18px] w-0.5 rounded-full bg-accent-amber" aria-hidden="true" />
          <span className="text-[17px] font-medium leading-6 text-text">
            Требует внимания
          </span>
        </span>
        <span
          className="rounded-[10px] border px-3 py-1.5 text-[13px] tabular-nums"
          style={
            total > 0
              ? {
                  background: 'var(--color-accent)',
                  borderColor: 'var(--color-accent)',
                  color: 'var(--color-accent-ink)',
                  fontWeight: 600,
                }
              : {
                  background: 'transparent',
                  borderColor: 'var(--color-line)',
                  color: 'var(--color-text-muted)',
                }
          }
        >
          {isPending ? '…' : total}
        </span>
      </span>

      {/* Подпись (прототип .sig-cap) */}
      <span
        className="block text-[14px] leading-5 text-text"
        style={{ marginTop: 8 }}
      >
        {scope === 'all' ? 'Сигналы по всем вашим доскам' : 'Сигналы по этой доске'}
      </span>

    </button>
  );
}
