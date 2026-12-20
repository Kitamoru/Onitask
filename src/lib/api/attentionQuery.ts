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