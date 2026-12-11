'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { TextInput } from '@/components/ui/desk-ui';
import { searchTasksLexical, searchTasksSemantic } from '@/lib/api/search';
import {
  SEARCH_DEBOUNCE_MS,
  SEARCH_SOURCE_LABEL,
  formatTaskNumber,
  mergeSearchResults,
  normalizeSearchQuery,
  shouldRunSemantic,
} from '@/lib/search';
import type { SearchHit, SearchScope } from '@/types/search';

export interface TaskSearchProps {
  scope: SearchScope;
  /** Обязателен при scope='workspace'. */
  workspaceId?: string;
  /** Переход в задачу из результата (useTaskNavigator у вызывающего). */
  onOpenTask: (hit: SearchHit) => void;
  /**
   * Экран скрывает контент на время поиска: карточки досок на «Столе»,
   * колонки на Flow Board. Виджет «Требует внимания» остаётся.
   */
  onActiveChange?: (active: boolean) => void;
}

/**
 * Поле поиска по задачам (ONIT-105).
 *
 * Лексика уходит сразу после дебаунса, смысл — отдельным запросом и только
 * если запрос не короткий и не номер. Выдача сливается через RRF, поэтому
 * лексические результаты видны, не дожидаясь эмбеддинга.
 */
export function TaskSearch({
  scope,
  workspaceId,
  onOpenTask,
  onActiveChange,
}: TaskSearchProps) {
  const [value, setValue] = useState('');
  const [lexical, setLexical] = useState<SearchHit[] | null>(null);
  const [semantic, setSemantic] = useState<SearchHit[] | null>(null);
  const [lexicalLoading, setLexicalLoading] = useState(false);
  const [semanticLoading, setSemanticLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Колбэк держим в ref: иначе нестабильная ссылка перезапускала бы эффект
  // поиска на каждом рендере вызывающего экрана.
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  const query = normalizeSearchQuery(value);
  const active = query.length > 0;

  useEffect(() => {
    onActiveChangeRef.current?.(query.length > 0);
  }, [query]);

  useEffect(() => {
    if (!query) {
      setLexical(null);
      setSemantic(null);
      setLexicalLoading(false);
      setSemanticLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setLexical(null);
    setSemantic(null);
    setError(null);
    setLexicalLoading(true);
    setSemanticLoading(false);

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const hits = await searchTasksLexical({
            scope,
            workspaceId,
            query,
            signal: controller.signal,
          });
          if (!controller.signal.aborted) setLexical(hits);
        } catch (err) {
          if (!controller.signal.aborted) {
            setError(err instanceof Error ? err.message : 'Не удалось выполнить поиск');
          }
        } finally {
          if (!controller.signal.aborted) setLexicalLoading(false);
        }

        if (controller.signal.aborted || !shouldRunSemantic(query)) return;

        setSemanticLoading(true);
        try {
          const hits = await searchTasksSemantic({
            scope,
            workspaceId,
            query,
            signal: controller.signal,
          });
          if (!controller.signal.aborted) setSemantic(hits);
        } catch {
          // Смысл — дополнение к лексике: его сбой выдачу не ломает.
        } finally {
          if (!controller.signal.aborted) setSemanticLoading(false);
        }
      })();
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, scope, workspaceId]);

  const results = useMemo(
    () => mergeSearchResults(lexical ?? [], semantic ?? []),
    [lexical, semantic],
  );

  const showEmpty =
    active && !lexicalLoading && !semanticLoading && lexical !== null && results.length === 0;

  return (
    <div className="flex flex-col gap-3">
      <TextInput
        corner="panel"
        type="search"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Поиск задач"
        aria-label="Поиск задач"
        autoComplete="off"
      />

      {active && (
        <div className="flex flex-col gap-2">
          {(lexicalLoading || semanticLoading) && (
            <p className="flex items-center gap-2 text-xs font-medium leading-[14px] text-text-muted">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              {lexicalLoading ? 'Ищем…' : 'Ищем похожие…'}
            </p>
          )}

          {error && (
            <p className="text-xs font-medium leading-[14px]" style={{ color: '#EF4444' }}>
              {error}
            </p>
          )}

          {showEmpty && (
            <p className="text-body-sm text-text-muted">Ничего не найдено</p>
          )}

          {results.map((hit) => (
            <button
              key={hit.id}
              type="button"
              onClick={() => onOpenTask(hit)}
              className="flex w-full flex-col gap-1 p-3 text-left"
              style={{
                background: 'var(--color-surface)',
                border: '1px solid var(--color-line)',
                borderRadius: 'var(--radius-flowboard-section, 8px)',
              }}
            >
              <span className="flex items-center gap-2">
                {hit.task_number !== null && (
                  <span className="tabular-nums text-xs font-medium text-text-muted">
                    {formatTaskNumber(hit.task_number)}
                  </span>
                )}
                <span className="text-xs font-medium text-text-muted">
                  {SEARCH_SOURCE_LABEL[hit.source]}
                </span>
              </span>
              <span className="text-body-sm text-text">{hit.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
