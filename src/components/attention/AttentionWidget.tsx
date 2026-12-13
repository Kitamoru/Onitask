'use client';

import { useQuery } from '@tanstack/react-query';
import { getAttentionQueue } from '@/lib/api/attention';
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
 *   · подпись «Сигналы по …» 14px основным текстом;
 *   · пустое состояние «Ничего не ждёт вашего решения».
 *
 * Запрос лёгкий: limit=1, нужны только счётчики (они считаются до нарезки).
 */
export function AttentionWidget({ scope, workspaceId, onOpen }: AttentionWidgetProps) {
  const enabled = scope === 'all' || Boolean(workspaceId);
  const query = useQuery({
    // Отдельный ключ: шторка использует useInfiniteQuery с тем же scope, и общий
    // ключ столкнул бы две разные формы данных в одном кеше.
    queryKey: ['attention-counters', scope, workspaceId ?? 'all'] as const,
    queryFn: () => getAttentionQueue({ scope, workspaceId, filter: 'all', limit: 1 }),
    enabled,
    staleTime: 15_000,
  });

  const total = query.data?.counters.all ?? 0;
  const isPending = query.isPending && !query.data;
  const empty = total === 0 && !isPending;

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

      {/* Пустое состояние (прототип .oldest) */}
      {empty && (
        <span
          className="block text-[12px] font-medium leading-[14px] text-text-muted"
          style={{ marginTop: 4 }}
        >
          Ничего не ждёт вашего решения
        </span>
      )}
    </button>
  );
}
