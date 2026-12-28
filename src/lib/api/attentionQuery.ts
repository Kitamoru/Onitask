import type { QueryClient } from '@tanstack/react-query';

/**
 * Ключ и срок свежести счётчиков «Требует внимания».
 *
 * Префетч и виджет обязаны использовать ОДИН ключ и ОДИН срок свежести.
 * При разных значениях виджет считал только что принесённые данные
 * устаревшими и делал второй запрос - в логах Production было 2 ×
 * `attention/queue` на каждое открытие приложения.
 */
export const ATTENTION_COUNTERS_STALE_MS = 60_000;

/** Ключ кэша счётчиков «Требует внимания». */
export function attentionCountersQueryKey(
  scope: 'workspace' | 'all',
  workspaceId?: string,
): readonly ['attention-counters', 'workspace' | 'all', string] {
  return ['attention-counters', scope, workspaceId ?? 'all'] as const;
}

const ATTENTION_QUERY_ROOTS = new Set<string>(['attention-queue', 'attention-counters']);

/** Ключ относится к кэшу очереди/счётчиков «Требует внимания». */
export function isAttentionQueryKey(key: readonly unknown[]): boolean {
  return key.length > 0 && ATTENTION_QUERY_ROOTS.has(String(key[0]));
}

/**
 * Инвалидирует весь кэш «Требует внимания» (очередь и счётчики, все scope/filter).
 * Нужен после любого действия, меняющего состав очереди: ревью, перенос задачи,
 * эскалация, контрольная точка, снуз/анснуз — и из локальных мутаций, и из
 * внешних событий (Realtime tasks, broadcast task_changed, Telegram-бот).
 */
export function invalidateAttentionQueries(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    predicate: (query) => isAttentionQueryKey(query.queryKey),
  });
}
