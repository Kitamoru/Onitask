'use client';

import { useQuery } from '@tanstack/react-query';
import { NotchedPanel } from '@/components/ui/desk-ui/NotchedPanel';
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
  const isLoading = query.isPending && !query.data;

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
        <span className="flex flex-col gap-1">
          <span className="text-xs font-medium leading-[14px] text-text-muted">
            Требует внимания
          </span>
          <span className="text-body-sm text-text-muted">
            {scope === 'all' ? 'По всем доскам' : 'По этой доске'}
          </span>
        </span>
        {isLoading ? (
          <span
            aria-hidden
            className="inline-block h-5 w-6 animate-pulse blur-[2px]"
            style={{ background: 'var(--color-surface-strong, rgba(255,255,255,0.12))' }}
          />
        ) : (
          <span
            className="tabular-nums text-base font-medium leading-5"
            style={{ color: total > 0 ? 'var(--color-priority-amber-text, #F59E0B)' : '#FAFAFA' }}
          >
            {total}
          </span>
        )}
      </NotchedPanel>
    </button>
  );
}
