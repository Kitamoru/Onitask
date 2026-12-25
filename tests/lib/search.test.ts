import { describe, expect, it } from 'vitest';
import {
  MIN_SEMANTIC_QUERY_LENGTH,
  RRF_K,
  formatTaskNumber,
  isExactQuery,
  mergeSearchResults,
  normalizeSearchQuery,
  shouldRunSemantic,
} from '@/lib/search';
import type { SearchHit } from '@/types/search';

function hit(overrides: Partial<SearchHit> & { id: string }): SearchHit {
  return {
    workspace_id: 'ws-1',
    title: `Задача ${overrides.id}`,
    task_number: null,
    column: 'backlog',
    priority: 'medium',
    ...overrides,
  };
}

describe('normalizeSearchQuery', () => {
  it('схлопывает пробелы и обрезает края', () => {
    expect(normalizeSearchQuery('  поиск   задач  ')).toBe('поиск задач');
    expect(normalizeSearchQuery('   ')).toBe('');
  });
});

describe('shouldRunSemantic', () => {
  it('короткий запрос до модели не доходит', () => {
    expect(MIN_SEMANTIC_QUERY_LENGTH).toBeGreaterThan(2);
    expect(shouldRunSemantic('аб')).toBe(false);
    expect(shouldRunSemantic('  миг  ')).toBe(false);
    // Обрезок длиннее порога до модели доходит — отсекать его по смыслу
    // нельзя, для этого есть лексика с триграммами.
    expect(shouldRunSemantic('миграц')).toBe(true);
  });

  it('номер, чистое число и UUID — точный переход без смыслового поиска', () => {
    expect(isExactQuery('ONIT-41')).toBe(true);
    expect(isExactQuery('41')).toBe(true);
    expect(isExactQuery('8dc7c07b-352e-423f-9b78-98f2dec44e2c')).toBe(true);
    expect(shouldRunSemantic('ONIT-41')).toBe(false);
    expect(shouldRunSemantic('8dc7c07b-352e-423f-9b78-98f2dec44e2c')).toBe(false);
  });

  it('обычный запрос запускает смысловой канал', () => {
    expect(shouldRunSemantic('поиск задач')).toBe(true);
  });
});

describe('mergeSearchResults', () => {
  it('пустые списки дают пустую выдачу', () => {
    expect(mergeSearchResults([], [])).toEqual([]);
  });

  it('лексика не ждёт смысла: без семантики выдача — это лексика', () => {
    const lexical = [hit({ id: 'a', channel: 'exact' }), hit({ id: 'b', channel: 'fts' })];
    const merged = mergeSearchResults(lexical, []);
    expect(merged.map((r) => r.id)).toEqual(['a', 'b']);
    expect(merged[0].source).toBe('exact');
    expect(merged[1].source).toBe('fts');
  });

  it('смысловые результаты помечаются «по смыслу» и не повторяют лексику', () => {
    const lexical = [hit({ id: 'a', channel: 'trgm' })];
    const semantic = [hit({ id: 'a' }), hit({ id: 'c' })];
    const merged = mergeSearchResults(lexical, semantic);

    expect(merged).toHaveLength(2);
    expect(merged.map((r) => r.id).sort()).toEqual(['a', 'c']);
    // Задача, найденная обоими каналами, остаётся лексической.
    expect(merged.find((r) => r.id === 'a')?.source).toBe('trgm');
    expect(merged.find((r) => r.id === 'c')?.source).toBe('semantic');
  });

  it('RRF: задача из обоих списков ранжируется выше одиночной', () => {
    const lexical = [hit({ id: 'a', channel: 'trgm' }), hit({ id: 'b', channel: 'trgm' })];
    const semantic = [hit({ id: 'b' }), hit({ id: 'c' })];
    const merged = mergeSearchResults(lexical, semantic);

    expect(merged[0].id).toBe('b');
    expect(merged[0].score).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1), 10);
    expect(merged[1].score).toBeCloseTo(1 / (RRF_K + 1), 10);
  });
});

describe('formatTaskNumber', () => {
  it('без префикса — номер со знаком решётки', () => {
    expect(formatTaskNumber(41)).toBe('#41');
    expect(formatTaskNumber(null)).toBe('');
    expect(formatTaskNumber(undefined)).toBe('');
    expect(formatTaskNumber(Number.NaN)).toBe('');
    expect(formatTaskNumber(41, 'ONIT')).toBe('ONIT-41');
  });
});
