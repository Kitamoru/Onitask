'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Search as SearchIcon } from 'lucide-react';
import { NotchedPanel } from '@/components/ui/desk-ui/NotchedPanel';
import { searchTasksLexical, searchTasksSemantic } from '@/lib/api/search';
import {
  SEARCH_DEBOUNCE_MS,
  formatTaskNumber,
  isExactQuery,
  mergeSearchResults,
  normalizeSearchQuery,
  shouldRunSemantic,
} from '@/lib/search';
import { taskColumnLabel } from '@/lib/taskColumns';
import { dismissKeyboard } from '@/lib/telegramKeyboard';
import { useData } from '@/contexts/DataContext';
import { countActiveFilters, hasActiveFilters, type TaskFilters } from '@core/taskFilters';
import type { SearchHit, SearchScope } from '@/types/search';

const FILTER_SELECT_CLASS =
  'w-full rounded-md border border-white/10 bg-white/[0.04] px-2 py-1.5 text-[13px] text-text outline-none';

const PRIORITY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'low', label: 'Низкий' },
  { value: 'medium', label: 'Средний' },
  { value: 'high', label: 'Высокий' },
  { value: 'critical', label: 'Критический' },
];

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
  /**
   * Поле получило/потеряло фокус. По нему экран прячет нижнее меню:
   * пока открыта клавиатура, меню перекрывает выдачу.
   */
  onFocusChange?: (focused: boolean) => void;
}

/**
 * Поле поиска по задачам (ONIT-105).
 *
 * Визуальная структура — 1:1 с прототипом
 * docs/design/onitask-widget-dark-v11.html (renderSearch):
 *   · поле внутри notched-панели: лупа слева, input 16px, кнопка «×» справа;
 *   · акцентная рамка при фокусе;
 *   · выдача двумя блоками: «Совпадения» (лексика) и «Похожие по смыслу»;
 *   · в строке результата — номер задачи слева, статус справа, название снизу;
 *   · вхождение запроса подсвечивается (mark) без заливки.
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
  onFocusChange,
}: TaskSearchProps) {
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);
  const [lexical, setLexical] = useState<SearchHit[] | null>(null);
  const [semantic, setSemantic] = useState<SearchHit[] | null>(null);
  const [lexicalLoading, setLexicalLoading] = useState(false);
  const [semanticLoading, setSemanticLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<TaskFilters>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [tagsInput, setTagsInput] = useState('');
  const { state } = useData();

  const assignees = useMemo(
    () =>
      state.workers.items
        .filter(
          (w) =>
            w.type === 'human' &&
            w.is_active !== false &&
            (w.display_name ?? '').trim().length > 0,
        )
        .map((w) => ({ id: w.id, name: w.display_name })),
    [state.workers.items],
  );

  // Колбэк держим в ref: иначе нестабильная ссылка перезапускала бы эффект
  // поиска на каждом рендере вызывающего экрана.
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  const query = normalizeSearchQuery(value);
  const filtersActive = hasActiveFilters(filters);
  const activeFilterCount = countActiveFilters(filters);
  const active = query.length > 0 || filtersActive;
  const accent = active || focused;

  useEffect(() => {
    onActiveChangeRef.current?.(active);
  }, [active]);

  // Фокус — отдельный сигнал: клавиатура появляется раньше, чем в запросе
  // есть хоть один символ, а меню должно уйти уже на тапе по полю.
  const onFocusChangeRef = useRef(onFocusChange);
  onFocusChangeRef.current = onFocusChange;

  useEffect(() => {
    onFocusChangeRef.current?.(focused);
  }, [focused]);

  // Уход со страницы сбрасывает состояние поиска: иначе меню осталось бы
  // спрятанным на следующем экране (состояние поиска общее для приложения).
  useEffect(
    () => () => {
      onActiveChangeRef.current?.(false);
      onFocusChangeRef.current?.(false);
    },
    [],
  );

  useEffect(() => {
    if (!query && !filtersActive) {
      setLexical(null);
      setSemantic(null);
      setLexicalLoading(false);
      setSemanticLoading(false);
      setError(null);
      return;
    }

    // Не сбрасываем прежние результаты при каждом вводе символа — иначе
    // выдача мигает (пусто → скелетон → результаты). Новые ответы заменят
    // старые, а loading-состояния покажут, что запрос идёт.
    const semanticEnabled = query.length > 0 && shouldRunSemantic(query);
    setError(null);
    if (!semanticEnabled) setSemantic(null);
    // Loading включаем сразу, а не после дебаунса: иначе первые 400 мс при
    // пустой выдаче показывается «Ничего не найдено», хотя запрос ещё не ушёл.
    setLexicalLoading(true);
    setSemanticLoading(semanticEnabled);

    const controller = new AbortController();
    const timer = setTimeout(() => {
      // Лексика и смысл идут параллельно: смысл больше не ждёт завершения
      // лексики (раньше выдача приходила двумя волнами и позже).
      const lexicalRequest = searchTasksLexical({
        scope,
        workspaceId,
        query,
        filters,
        signal: controller.signal,
      }).then(
        (hits) => {
          if (!controller.signal.aborted) setLexical(hits);
        },
        (err) => {
          if (!controller.signal.aborted) {
            setError(err instanceof Error ? err.message : 'Не удалось выполнить поиск');
          }
        },
      ).finally(() => {
        if (!controller.signal.aborted) setLexicalLoading(false);
      });

      const semanticRequest = semanticEnabled
        ? searchTasksSemantic({
            scope,
            workspaceId,
            query,
            filters,
            signal: controller.signal,
          }).then(
            (hits) => {
              if (!controller.signal.aborted) setSemantic(hits);
            },
            () => {
              // Смысл — дополнение к лексике: его сбой выдачу не ломает.
              if (!controller.signal.aborted) setSemantic([]);
            },
          ).finally(() => {
            if (!controller.signal.aborted) setSemanticLoading(false);
          })
        : Promise.resolve();

      void Promise.all([lexicalRequest, semanticRequest]);
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, filters, filtersActive, scope, workspaceId]);

  const results = useMemo(
    () => mergeSearchResults(lexical ?? [], semantic ?? []),
    [lexical, semantic],
  );

  // RRF-слияние оставляет общую выдачу; прототип показывает её двумя
  // блоками. Задача, найденная обоими каналами, остаётся в «Совпадениях».
  const lexicalHits = results.filter((hit) => hit.source !== 'semantic');
  const semanticHits = results.filter((hit) => hit.source === 'semantic');

  const exact = isExactQuery(query);
  const semanticEnabled = query.length > 0 && shouldRunSemantic(query);
  const loading = lexicalLoading || semanticLoading;

  const updateFilters = (patch: Partial<TaskFilters>) => {
    setFilters((prev) => {
      const next: TaskFilters = { ...prev, ...patch };
      if (!next.assignee_ids?.length) delete next.assignee_ids;
      if (next.unassigned !== true) delete next.unassigned;
      if (!next.columns?.length) delete next.columns;
      if (!next.priorities?.length) delete next.priorities;
      if (!next.tags?.length) delete next.tags;
      if (!next.deadline_state) delete next.deadline_state;
      if (!next.tags_mode || next.tags_mode === 'any') delete next.tags_mode;
      if (!next.deadline_from) delete next.deadline_from;
      if (!next.deadline_to) delete next.deadline_to;
      if (!next.sprint_id) delete next.sprint_id;
      return next;
    });
  };

  const resetFilters = () => {
    setFilters({});
    setTagsInput('');
  };

  /** Подсветка вхождения запроса в тексте (прототип: <mark>). */
  function hl(rawText: string | null | undefined, q: string) {
    const text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
    if (!q) return <>{text}</>;
    const i = text.toLowerCase().indexOf(q.toLowerCase());
    if (i < 0) return <>{text}</>;
    return (
      <>
        {text.slice(0, i)}
        <mark>{text.slice(i, i + q.length)}</mark>
        {text.slice(i + q.length)}
      </>
    );
  }

  function renderHit(hit: (typeof results)[number], semanticHit: boolean) {
    const number = formatTaskNumber(hit.task_number, hit.prefix);
    const status = taskColumnLabel(hit.column);
    return (
      <NotchedPanel
        key={hit.id}
        corner="panel"
        notch={8}
        borderWidth={1}
        border="var(--color-line)"
        fill="var(--color-surface)"
      >
        <button
          type="button"
          onClick={() => {
            // Клавиатуру снимаем синхронно, но открытие не откладываем:
            // задержка 240–480 мс воспринималась как лаг. Высота шторки при
            // этом больше не зависит от анимации клавиатуры — BottomSheet
            // стартует с полной высоты и не дорастает после её закрытия.
            dismissKeyboard();
            onOpenTask(hit);
          }}
          className="flex w-full flex-col gap-1 p-3 text-left"
        >
          <span className="flex items-center justify-between gap-2">
            {number && (
              <span className="font-mono text-xs text-text-muted">
                {hl(number, query)}
              </span>
            )}
            <span
              className="text-xs"
              style={{ color: semanticHit ? 'var(--color-signal-cyan)' : undefined }}
            >
              {semanticHit ? `≈ по смыслу · ${status}` : status}
            </span>
          </span>
          <span className="text-sm leading-[18px] font-medium text-text">
            {hl(hit.title, semanticHit ? '' : query)}
          </span>
        </button>
      </NotchedPanel>
    );
  }

  return (
    <div className="flex flex-col gap-3" role="search">
      {/* Поле внутри notched-панели: лупа + input + × (прототип .search) */}
      <NotchedPanel
        corner="panel"
        notch={8}
        borderWidth={1}
        border={accent ? 'var(--color-accent)' : 'var(--color-line)'}
        fill="var(--color-surface)"
        className="w-full transition-colors duration-200"
      >
        <div
          className="flex items-center gap-2"
          style={{ height: 44, paddingLeft: 12, paddingRight: 4 }}
        >
          <SearchIcon
            className="flex-none"
            width={18}
            height={18}
            style={{ color: 'var(--color-text-muted)' }}
            aria-hidden="true"
          />
          <input
            type="search"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder="Найти задачу: слова, смысл или ALP-41"
            aria-label="Поиск по задачам"
            autoComplete="off"
            enterKeyHint="search"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-base text-text outline-none placeholder:text-[14px] placeholder:text-text-muted"
          />
          {value && (
            <button
              type="button"
              aria-label="Очистить"
              onClick={() => {
                setValue('');
                (document.activeElement as HTMLElement | null)?.blur();
              }}
              className="flex flex-none items-center justify-center border-0 bg-transparent text-text-muted"
              style={{ width: 36, height: 36, fontSize: 18, lineHeight: 1 }}
            >
              ×
            </button>
          )}
        </div>
      </NotchedPanel>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setFiltersOpen((v) => !v)}
          aria-expanded={filtersOpen}
          className={
            activeFilterCount > 0
              ? 'rounded-md border border-[var(--color-accent)] bg-[var(--color-accent)]/10 px-3 py-1.5 text-xs font-medium text-text'
              : 'rounded-md border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs text-text-muted'
          }
        >
          Фильтры{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
        </button>
        {filtersActive && (
          <button
            type="button"
            onClick={resetFilters}
            className="text-xs text-text-muted underline-offset-2 hover:underline"
          >
            Сбросить
          </button>
        )}
      </div>

      {filtersOpen && (
        <div className="flex flex-col gap-2.5 rounded-md border border-white/10 bg-white/[0.03] p-3">
          <label className="flex flex-col gap-1 text-[11px] text-text-muted">
            Исполнитель
            <select
              value={filters.unassigned ? '__unassigned__' : filters.assignee_ids?.[0] ?? ''}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) updateFilters({ assignee_ids: undefined, unassigned: undefined });
                else if (v === '__unassigned__')
                  updateFilters({ assignee_ids: undefined, unassigned: true });
                else updateFilters({ assignee_ids: [v], unassigned: undefined });
              }}
              className={FILTER_SELECT_CLASS}
            >
              <option value="">Все исполнители</option>
              <option value="__unassigned__">Без исполнителя</option>
              {assignees.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-[11px] text-text-muted">
              Статус
              <select
                value={filters.columns?.[0] ?? ''}
                onChange={(e) =>
                  updateFilters({ columns: e.target.value ? [e.target.value] : undefined })
                }
                className={FILTER_SELECT_CLASS}
              >
                <option value="">Все</option>
                {(['backlog', 'in_progress', 'review', 'done'] as const).map((c) => (
                  <option key={c} value={c}>
                    {taskColumnLabel(c)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-text-muted">
              Дедлайн
              <select
                value={filters.deadline_state ?? ''}
                onChange={(e) =>
                  updateFilters({
                    deadline_state: e.target.value
                      ? (e.target.value as TaskFilters['deadline_state'])
                      : undefined,
                  })
                }
                className={FILTER_SELECT_CLASS}
              >
                <option value="">Любой</option>
                <option value="overdue">Просроченные</option>
                <option value="today">Сегодня</option>
                <option value="week">На неделю</option>
                <option value="none">Без срока</option>
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-[11px] text-text-muted">
              Приоритет
              <select
                value={filters.priorities?.[0] ?? ''}
                onChange={(e) =>
                  updateFilters({ priorities: e.target.value ? [e.target.value] : undefined })
                }
                className={FILTER_SELECT_CLASS}
              >
                <option value="">Любой</option>
                {PRIORITY_OPTIONS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-text-muted">
              Теги (через запятую)
              <input
                type="text"
                value={tagsInput}
                onChange={(e) => {
                  const v = e.target.value;
                  setTagsInput(v);
                  const parsed = v
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean);
                  updateFilters({ tags: parsed.length > 0 ? parsed : undefined });
                }}
                placeholder="напр. срочно, бекенд"
                className={FILTER_SELECT_CLASS}
              />
            </label>
          </div>
        </div>
      )}

      {active && (
        <div className="flex flex-col gap-2" style={{ marginTop: 12 }} aria-live="polite">
          {error && (
            <p className="text-xs font-medium leading-[14px]" style={{ color: '#EF4444' }}>
              {error}
            </p>
          )}

          {/* «Совпадения» — лексические находки */}
          {lexicalHits.length > 0 && (
            <>
              <p
                className="text-xs font-medium leading-[14px] text-text-muted"
                style={{ marginTop: 8 }}
              >
                {query ? 'Совпадения' : 'Найдено'}
              </p>
              {lexicalHits.map((hit) => renderHit(hit, false))}
            </>
          )}

          {/* Номер задачи — точный переход, смысловой поиск не нужен */}
          {exact && lexicalHits.length === 0 && (
            <p
              className="text-xs font-medium leading-[14px] text-text-muted"
              style={{ marginTop: 8 }}
            >
              Задачи {query.toUpperCase()} нет
            </p>
          )}

          {/* Короткий запрос — смысловой канал ещё не запускается */}
          {query.length > 0 && !exact && !semanticEnabled && lexicalHits.length === 0 && (
            <p
              className="text-xs font-medium leading-[14px] text-text-muted"
              style={{ marginTop: 8 }}
            >
              Продолжайте вводить…
            </p>
          )}

          {/* «Похожие по смыслу» — отдельный канал, приходит позже */}
          {semanticEnabled && (
            <>
              <p
                className="text-xs font-medium leading-[14px] text-text-muted"
                style={{ marginTop: 8 }}
              >
                Похожие по смыслу
              </p>

              {semanticLoading && semanticHits.length === 0 &&
                [1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="h-14 rounded-[4px] bg-gradient-to-r from-[#141414] via-[#1d1d1d] to-[#141414] bg-[length:200%_100%] motion-safe:animate-[sk_1.2s_linear_infinite]"
                    aria-hidden="true"
                  />
                ))}

              {semanticHits.map((hit) => renderHit(hit, true))}
            </>
          )}

          {!loading && !error && results.length === 0 && lexicalHits.length === 0 && (
            <p className="text-sm text-text-muted">Ничего не найдено</p>
          )}
        </div>
      )}
    </div>
  );
}
