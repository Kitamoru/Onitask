'use client';

import { useQuery } from '@tanstack/react-query';
import { NotchedPanel } from '@/components/ui/desk-ui/NotchedPanel';
import { CountBadge } from '@/components/ui/desk-ui/CountBadge';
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
 * Запрос лёгкий: limit=1, нужны только счётчики (они считаются до нарезки).
 * Визуальная структура соответствует прототипу docs/design/onitask-widget-dark-v11.html:
 * акцентная вертикальная линия слева, заголовок, подпись «Сигналы по…»,
 * счётчик в оранжевом бейдже (если >0) или контурном (если 0), пустое состояние.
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
      className="block w-full text-left disabled:cursor-default"
    >
      <NotchedPanel
        corner="action"
        radius={4}
        notch={8}
        borderWidth={1}
        border="var(--color-line)"
        fill="var(--color-surface)"
        contentClassName="flex items-center justify-between gap-3 p-3"
      >
        {/* Акцентная вертикальная линия слева, как в прототипе (.bar) */}
        <span className="h-4 w-0.5 bg-accent-amber flex-none" aria-hidden="true" />
        <span className="flex flex-col gap-1">
          <span className="text-xs font-medium leading-[14px] text-text-muted">
            Требует внимания
          </span>
          <span className="text-body-sm text-text-muted">
            {scope === 'all' ? 'Сигналы по всем вашим доскам' : 'Сигналы по этой доске'}
          </span>
        </span>
        {isPending ? (
          <CountBadge>…</CountBadge>
        ) : total > 0 ? (
          <span className="bg-accent-amber border-accent-amber text-accent-ink">
            <CountBadge>{total}</CountBadge>
          </span>
        ) : (
          <CountBadge>{total}</CountBadge>
        )}
      </NotchedPanel>
      {empty && (
        <p className="mt-1 text-body-sm text-text-muted">
          Ничего не ждёт вашего решения
        </p>
      )}
    </button>
  );
}
