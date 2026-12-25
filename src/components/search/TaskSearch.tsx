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
import { dismissKeyboard, dismissKeyboardThen } from '@/lib/telegramKeyboard';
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
  /**
   * Поле получило/потеряло фокус. По нему экран прячет нижнее меню:
   * пока открыта клавиатура, меню перекрывает выдачу.
   */
  onFocusChange?: (focused: boolean) => void;
  /**
   * Открытие задачи не уводит с экрана (FlowBoard): нужно дождаться реального
   * закрытия клавиатуры, иначе шторка стартует во время её анимации.
   * На «Столе» клик уводит на другой маршрут — там ждать незачем.
   */
  waitForKeyboardClose?: boolean;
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
  waitForKeyboardClose = false,
}: TaskSearchProps) {
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);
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
  const accent = active || focused;

  useEffect(() => {
    onActiveChangeRef.current?.(query.length > 0);
  }, [query]);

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
    if (!query) {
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
    const semanticEnabled = shouldRunSemantic(query);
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
  }, [query, scope, workspaceId]);

  const results = useMemo(
    () => mergeSearchResults(lexical ?? [], semantic ?? []),
    [lexical, semantic],
  );

  // RRF-слияние оставляет общую выдачу; прототип показывает её двумя
  // блоками. Задача, найденная обоими каналами, остаётся в «Совпадениях».
  const lexicalHits = results.filter((hit) => hit.source !== 'semantic');
  const semanticHits = results.filter((hit) => hit.source === 'semantic');

  const exact = isExactQuery(query);
  const semanticEnabled = shouldRunSemantic(query);
  const loading = lexicalLoading || semanticLoading;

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
            if (waitForKeyboardClose) {
              // FlowBoard: шторка откроется поверх этого же экрана — ждём,
              // пока клавиатура реально закроется и viewport стабилизируется.
              dismissKeyboardThen(() => onOpenTask(hit));
            } else {
              // «Стол»: клик уводит на другой маршрут, клавиатура закроется
              // при размонтировании поля — задерживать переход не нужно.
              dismissKeyboard();
              onOpenTask(hit);
            }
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
                Совпадения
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
          {!exact && !semanticEnabled && lexicalHits.length === 0 && (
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
