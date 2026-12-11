import type { SearchHit, SearchMode, SearchScope } from '@/types/search';
import { normalizeSearchQuery } from '@/lib/search';

/**
 * Клиент поиска по задачам (ONIT-105).
 *
 * Авторизация — как у остальных ручек: `x-init-data` + `init_data` в теле.
 *
 * Смысловой канал кешируется на клиенте по (скоуп, запрос): повторный ввод того
 * же запроса не доходит до сети вовсе. Это вторая линия экономии лимита
 * NeuralDeep (первая — кеш эмбеддинга в Edge), и она же делает повторный
 * запрос мгновенным.
 */

const SEMANTIC_CACHE_TTL_MS = 60_000;

const semanticCache = new Map<string, { items: SearchHit[]; expiresAt: number }>();

function getTelegramInitData(): string {
  if (typeof window !== 'undefined' && (window as any).Telegram?.WebApp?.initData) {
    return (window as any).Telegram.WebApp.initData;
  }
  return '';
}

function getErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === 'string' && error) return error;
  }
  return fallback;
}

export interface SearchParams {
  scope: SearchScope;
  workspaceId?: string;
  query: string;
  limit?: number;
  signal?: AbortSignal;
}

async function callSearch(mode: SearchMode, params: SearchParams): Promise<SearchHit[]> {
  const initData = getTelegramInitData();
  const response = await fetch('/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-init-data': initData },
    body: JSON.stringify({
      init_data: initData,
      scope: params.scope,
      mode,
      ...(params.scope === 'workspace' ? { workspace_id: params.workspaceId } : {}),
      query: params.query,
      limit: params.limit ?? 20,
    }),
    signal: params.signal,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось выполнить поиск'));
  }
  const items = (payload as { data?: { items?: unknown } })?.data?.items;
  return Array.isArray(items) ? (items as SearchHit[]) : [];
}

export function searchTasksLexical(params: SearchParams): Promise<SearchHit[]> {
  return callSearch('lexical', params);
}

/** Ключ кеша: скоуп + доска + нормализованный запрос. */
function semanticCacheKey(params: SearchParams): string {
  return [
    params.scope,
    params.scope === 'workspace' ? params.workspaceId ?? '' : 'all',
    normalizeSearchQuery(params.query),
  ].join('|');
}

export async function searchTasksSemantic(params: SearchParams): Promise<SearchHit[]> {
  const key = semanticCacheKey(params);
  const cached = semanticCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.items;

  const items = await callSearch('semantic', params);
  semanticCache.set(key, { items, expiresAt: Date.now() + SEMANTIC_CACHE_TTL_MS });
  return items;
}

/** Только для тестов: сбросить кеш смыслового канала. */
export function clearSemanticSearchCache(): void {
  semanticCache.clear();
}
