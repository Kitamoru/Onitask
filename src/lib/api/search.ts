import type { SearchHit, SearchMode, SearchScope } from '@/types/search';
import type { TaskFilters } from '@core/taskFilters';
import { normalizeSearchQuery } from '@/lib/search';
import { getCurrentInitData } from '@/lib/telegramInitData';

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
  /** Фильтры задач (190); можно без query — тогда mode='lexical' вернёт выборку по фильтрам. */
  filters?: TaskFilters;
  limit?: number;
  signal?: AbortSignal;
}

/**
 * Привести элемент выдачи к безопасной форме. Сервер (особенно Edge
 * task-search) может вернуть неполный объект: без id/workspace_id открыть
 * задачу нельзя, а title обязан быть строкой — иначе падает подсветка.
 */
function normalizeSearchHit(raw: unknown): SearchHit | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || !item.id) return null;
  if (typeof item.workspace_id !== 'string' || !item.workspace_id) return null;
  return {
    ...(item as unknown as SearchHit),
    id: item.id,
    workspace_id: item.workspace_id,
    title: typeof item.title === 'string' ? item.title : '',
    task_number:
      typeof item.task_number === 'number' && Number.isFinite(item.task_number)
        ? item.task_number
        : null,
    column: typeof item.column === 'string' ? item.column : null,
    priority: typeof item.priority === 'string' ? item.priority : null,
    prefix: typeof item.prefix === 'string' ? item.prefix : null,
  };
}

async function callSearch(mode: SearchMode, params: SearchParams): Promise<SearchHit[]> {
  if (mode === 'semantic' && !normalizeSearchQuery(params.query)) return [];
  const initData = getCurrentInitData();
  const response = await fetch('/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-init-data': initData },
    body: JSON.stringify({
      init_data: initData,
      scope: params.scope,
      mode,
      ...(params.scope === 'workspace' ? { workspace_id: params.workspaceId } : {}),
      query: params.query,
      ...(params.filters ? { filters: params.filters } : {}),
      limit: params.limit ?? 20,
    }),
    signal: params.signal,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось выполнить поиск'));
  }
  const items = (payload as { data?: { items?: unknown } })?.data?.items;
  if (!Array.isArray(items)) return [];
  return items
    .map(normalizeSearchHit)
    .filter((hit): hit is SearchHit => hit !== null);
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
    JSON.stringify(params.filters ?? {}),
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
