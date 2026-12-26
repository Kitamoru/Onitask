/**
 * Клиентские типы поиска по задачам (ONIT-105).
 *
 * Лексика и смысл приходят РАЗНЫМИ запросами и сливаются на клиенте через RRF:
 * лексика не ждёт эмбеддинг (ADR-2026-12-11 · RISK-00, п. 7).
 */

export type SearchScope = 'workspace' | 'all';

export type SearchMode = 'lexical' | 'semantic';

/** Канал, которым найдена задача. `semantic` — «по смыслу», `filter` — выборка по фильтрам без текста. */
export type SearchChannel = 'exact' | 'trgm' | 'fts' | 'semantic' | 'filter';

export interface SearchHit {
  id: string;
  workspace_id: string;
  title: string;
  task_number: number | null;
  /** Префикс доски («ALP») — из workspaces.task_prefix. */
  prefix?: string | null;
  column: string | null;
  priority: string | null;
  /** Заполняется только лексическим каналом. */
  channel?: SearchChannel;
  /** Заполняется только смысловым каналом. */
  similarity?: number;
}

export interface SearchResult extends SearchHit {
  source: SearchChannel;
  /** RRF-балл: сумма вкладов списков, в которых встретилась задача. */
  score: number;
}
