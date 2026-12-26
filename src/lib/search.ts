import type { SearchHit, SearchResult } from '@/types/search';

/**
 * Чистая логика поиска (ONIT-105): нормализация, условия запуска смыслового
 * канала и RRF-слияние двух списков.
 *
 * Почему условия запуска семантики — не оптимизация, а приёмка: лимит
 * NeuralDeep 60 RPM общий на пять потребителей, поэтому короткие запросы и
 * номера задач до модели не доходят вовсе.
 */

/** Константа RRF: сглаживает разницу между первыми позициями списков. */
export const RRF_K = 60;

/** Короче этого смысловой канал не запускается (эмбеддинг короткого текста — шум). */
export const MIN_SEMANTIC_QUERY_LENGTH = 4;

/** Дебаунс ввода (ADR: 300–450 мс). */
export const SEARCH_DEBOUNCE_MS = 400;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FULL_ID_RE = /^[A-Za-z0-9_]+-[0-9]+$/;
const NUMBER_RE = /^[0-9]+$/;

/** Пробелы схлопываются: «поиск   задач» и «поиск задач» — один запрос. */
export function normalizeSearchQuery(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Номер («ONIT-41»), чистое число или UUID: точный переход без смыслового
 * поиска — эмбеддинг здесь не только лишний, но и вредный (подмешивает шум).
 */
export function isExactQuery(query: string): boolean {
  const q = normalizeSearchQuery(query);
  return UUID_RE.test(q) || FULL_ID_RE.test(q) || NUMBER_RE.test(q);
}

export function shouldRunSemantic(query: string): boolean {
  const q = normalizeSearchQuery(query);
  if (q.length < MIN_SEMANTIC_QUERY_LENGTH) return false;
  return !isExactQuery(q);
}

/**
 * RRF-слияние. Задача, найденная обоими каналами, показывается один раз с
 * суммой вкладов; смысловые совпадения помечаются `semantic` («по смыслу») и
 * не повторяют лексические.
 */
export function mergeSearchResults(
  lexical: SearchHit[],
  semantic: SearchHit[],
): SearchResult[] {
  const byId = new Map<string, SearchResult>();

  lexical.forEach((hit, index) => {
    byId.set(hit.id, {
      ...hit,
      source: hit.channel ?? 'trgm',
      score: 1 / (RRF_K + index + 1),
    });
  });

  semantic.forEach((hit, index) => {
    const contribution = 1 / (RRF_K + index + 1);
    const existing = byId.get(hit.id);
    if (existing) {
      existing.score += contribution;
      return;
    }
    byId.set(hit.id, { ...hit, source: 'semantic', score: contribution });
  });

  return [...byId.values()].sort((a, b) => b.score - a.score);
}

/** Подпись канала в выдаче. */
export const SEARCH_SOURCE_LABEL: Record<SearchResult['source'], string> = {
  exact: 'Точное совпадение',
  trgm: 'По названию',
  fts: 'По словоформе',
  semantic: 'По смыслу',
  filter: 'По фильтру',
};

/** «ONIT-41» из префикса доски и номера; без префикса — только номер. */
export function formatTaskNumber(
  taskNumber: number | null | undefined,
  prefix?: string | null,
): string {
  if (typeof taskNumber !== 'number' || !Number.isFinite(taskNumber)) return '';
  return prefix ? `${prefix}-${taskNumber}` : `#${taskNumber}`;
}
