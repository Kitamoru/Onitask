/**
 * Загрузчик данных доски: чистая (без React) логика сетевого слоя.
 *
 * Зачем отдельный модуль. Раньше loadBoardsData в DataContext одновременно
 * ждал initData, отменял предыдущий запрос, повторял при сбое, применял
 * результат и писал диагностику. Отмена «предыдущей» загрузки била по
 * загрузке ДРУГОЙ доски, повтор мог применить данные устаревшей доски, а
 * оборванная загрузка после очистки стора оставляла доску пустой.
 *
 * Здесь остался только сетевой слой на базе React Query:
 *  - один запрос на ключ (доска + режим): параллельные вызовы делят промис,
 *    а запросы РАЗНЫХ досок независимы и друг друга не отменяют;
 *  - повтор один раз и только при временном сбое (сеть, таймаут, 5xx);
 *    ответы сервера 4xx не повторяются;
 *  - последний успешный ответ по доске лежит в кэше (peek) — смена доски
 *    может мгновенно показать его и обновить в фоне;
 *  - таймаут и initData внедряются снаружи — модуль тестируется в node.
 *
 * Применение результата к стору остаётся в DataContext; правило «применять
 * ли этот ответ» вынесено в shouldApplyBoardResult и покрыто тестами.
 */
import type { QueryClient } from '@tanstack/react-query';
import { BOARDS_DATA_TIMEOUT_MS } from '@/lib/latestLoadGuard';
import { BOARD_UNAVAILABLE_CODE } from './boardDataError';

/** Ответ POST /api/workspaces/my-data (поле data). Типы полей — на стороне DataContext. */
export interface BoardPayload {
  workers?: any[];
  allWorkspaceWorkers?: any[];
  workspaces?: any[];
  tasks?: any[];
  metrics?: any;
  sprintsByWorkspace?: Record<string, unknown>;
}

export interface BoardLoadOptions {
  partial?: boolean;
}

/** Нечем авторизоваться: Telegram SDK не отдал initData за отведённое время. */
export class NoInitDataError extends Error {
  constructor() {
    super('init_data_unavailable');
    this.name = 'NoInitDataError';
  }
}

/** Ошибка загрузки доски. status — HTTP-код ответа, если он был. */
export class BoardLoadError extends Error {
  readonly status: number | null;
  readonly transient: boolean;
  constructor(message: string, status: number | null, transient: boolean) {
    super(message);
    this.name = 'BoardLoadError';
    this.status = status;
    this.transient = transient;
  }
}

/** Временный сбой: обрыв сети, таймаут, ответ 5xx. 4xx повтор не изменит. */
export function isTransientBoardError(err: unknown): boolean {
  if (err instanceof NoInitDataError) return false;
  if (err instanceof BoardLoadError) return err.transient;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  // fetch() при обрыве сети падает TypeError, а не ответом сервера.
  return err instanceof TypeError;
}

export const BOARD_DATA_KEY_PREFIX = 'board-data';

/** Ключ кэша: доска + режим. Один ключ — один запрос в полёте. */
export function boardDataQueryKey(workspaceId: string | undefined, partial: boolean) {
  return [BOARD_DATA_KEY_PREFIX, workspaceId ?? 'all', partial ? 'partial' : 'full'] as const;
}

export interface BoardLoaderDeps {
  queryClient: QueryClient;
  /** Возвращает initData; пустая строка — не появился за отведённое время. */
  getInitData: () => Promise<string>;
  fetchImpl?: typeof fetch;
  /** Таймаут одного запроса. */
  timeoutMs?: number;
  /** Пауза перед единственным повтором. */
  retryDelayMs?: number;
}

export interface BoardLoader {
  load: (workspaceId: string | undefined, options?: BoardLoadOptions) => Promise<BoardPayload>;
  /** Последний успешный ответ по доске и его возраст (мс), если есть. */
  peek: (
    workspaceId: string | undefined,
    partial?: boolean,
  ) => { payload: BoardPayload; ageMs: number } | null;
}

export function createBoardLoader(deps: BoardLoaderDeps): BoardLoader {
  const {
    queryClient,
    getInitData,
    fetchImpl,
    timeoutMs = BOARDS_DATA_TIMEOUT_MS,
    retryDelayMs = 1000,
  } = deps;

  async function request(
    workspaceId: string | undefined,
    partial: boolean,
    signal: AbortSignal | undefined,
  ): Promise<BoardPayload> {
    const initData = await getInitData();
    if (!initData) throw new NoInitDataError();

    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort);
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const doFetch = fetchImpl ?? fetch;
      // Обрыв сети/таймаут пробрасываем как есть: это временный сбой,
      // isTransientBoardError распознаёт его и разрешает один повтор.
      const res = await doFetch('/api/workspaces/my-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          init_data: initData,
          ...(workspaceId && { workspace_id: workspaceId }),
          ...(partial && { partial: true }),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({ error: res.statusText }));
        throw new BoardLoadError(
          errData?.error || 'Failed to load board data',
          res.status,
          res.status >= 500,
        );
      }

      const json = await res.json();
      if (!json?.success) {
        throw new BoardLoadError(json?.error || 'Failed to load board data', res.status, false);
      }
      // Ответ «деградация» — НЕ валидные данные: доска в нём пустая. Применять
      // его нельзя (задачи исчезнут), поэтому считаем это ошибкой загрузки.
      if (json?.degraded === true) {
        throw new BoardLoadError(BOARD_UNAVAILABLE_CODE, res.status, true);
      }
      return json.data as BoardPayload;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  return {
    load(workspaceId, options) {
      const partial = options?.partial ?? false;
      return queryClient.fetchQuery({
        queryKey: boardDataQueryKey(workspaceId, partial),
        queryFn: ({ signal }) => request(workspaceId, partial, signal),
        // Всегда идём в сеть (staleTime 0), но параллельные вызовы по одному
        // ключу делят один запрос.
        staleTime: 0,
        // Кэш нужен как «последний известный ответ» для мгновенной смены доски.
        gcTime: 5 * 60_000,
        // Ответ — сотни задач; глубокое сравнение для structural sharing
        // здесь только тратит время.
        structuralSharing: false,
        // Бюджет ретраев — не более одного повтора на запрос (план нагрузки, шаг 6).
        retry: (failureCount, err) => failureCount < 1 && isTransientBoardError(err),
        // Джиттер 1–3 с: без него тысяча клиентов с независимыми таймерами
        // повторяет упавший запрос синхронно — ровно в момент деградации.
        retryDelay: () => retryDelayMs + Math.floor(Math.random() * 2 * retryDelayMs),
      });
    },

    peek(workspaceId, partial = true) {
      const key = boardDataQueryKey(workspaceId, partial);
      const state = queryClient.getQueryState<BoardPayload>(key);
      if (!state?.data || !state.dataUpdatedAt) return null;
      return { payload: state.data, ageMs: Date.now() - state.dataUpdatedAt };
    },
  };
}

/**
 * Применять ли ответ загрузки к стору.
 *
 * - Ответ по доске, которая уже не активна, к стору не применяется (иначе
 *   поздний ответ или повтор по прежней доске подменил бы задачи новой).
 * - «Узкая» загрузка (partial + workspace) независима: порядок внутри одного
 *   ключа гарантирует единый запрос в полёте, поэтому поколение не нужно.
 * - Остальные (полные/без workspace) подчиняются «последний вызов побеждает».
 */
export function shouldApplyBoardResult(args: {
  workspaceId?: string;
  partial: boolean;
  activeWorkspaceId: string | null;
  isLatestUnscoped: boolean;
}): boolean {
  const { workspaceId, partial, activeWorkspaceId, isLatestUnscoped } = args;
  if (workspaceId && activeWorkspaceId !== workspaceId) return false;
  const scoped = partial && Boolean(workspaceId);
  return scoped ? true : isLatestUnscoped;
}

/** Данные из кэша моложе этого возраста показываются сразу при смене доски. */
export const BOARD_CACHE_PAINT_MAX_AGE_MS = 60_000;
