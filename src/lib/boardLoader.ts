/**
 * Загрузчик данных доски: сетевой слой без React.
 *
 * ОТКАТ (2026-12-20, решение владельца): поведение загрузчика возвращено к
 * версии до 14 декабря — прямой запрос my-data без React Query, без кэша
 * ответов и без ожидания initData. Причина: после волны 14–15.12 приложение
 * начало показывать чёрный экран (источник найден: src/app/flowboard/page.tsx —
 * полноэкранный блок #0A0A0A, пока доска не нарисовалась).
 *
 * Что осталось от прежней версии модуля (сознательно, это не загрузчик):
 *  • таймаут одного запроса BOARDS_DATA_TIMEOUT_MS (30 с) — из плана нагрузки;
 *  • один повтор только при ВРЕМЕННОМ сбое (обрыв сети, таймаут, 5xx);
 *  • обработка ответа «degraded» (отказ БД) как ошибки загрузки — доска не
 *    должна остаться пустой (правка 18.12, план нагрузки);
 *  • правило «применять ли этот ответ к стору» (shouldApplyBoardResult).
 *
 * initData берётся СИНХРОННО (текущее значение), как до 14 декабря: ждать его
 * отдельным гейтом загрузчик больше не должен. Если initData ещё не пришёл,
 * загрузка повторяется, когда он появится (эффект авторизации зависит от
 * initData) — иначе доска осталась бы пустой навсегда.
 */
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
  /**
   * Принудительное обновление.
   *
   * Обычный повторный вызов присоединяется к запросу, который уже идёт
   * (второй сетевой запрос не нужен). С `force` клиент ждёт текущий запрос
   * и делает новый - после мутации данные должны быть свежими, а не теми,
   * что были запрошены до неё.
   */
  force?: boolean;
}

/** Нечем авторизоваться: Telegram SDK ещё не отдал initData. */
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

export interface BoardLoaderDeps {
  /** Текущий initData. Пустая строка — Telegram SDK его ещё не отдал. */
  getInitData: () => string;
  fetchImpl?: typeof fetch;
  /** Таймаут одного запроса. */
  timeoutMs?: number;
  /** Пауза перед единственным повтором, мс. */
  retryDelayMs?: number;
}

export interface BoardLoader {
  load: (workspaceId: string | undefined, options?: BoardLoadOptions) => Promise<BoardPayload>;
}

export function createBoardLoader(deps: BoardLoaderDeps): BoardLoader {
  const {
    getInitData,
    fetchImpl,
    timeoutMs = BOARDS_DATA_TIMEOUT_MS,
    retryDelayMs = 1500,
  } = deps;

  async function request(
    workspaceId: string | undefined,
    partial: boolean,
  ): Promise<BoardPayload> {
    const initData = getInitData();
    if (!initData) throw new NoInitDataError();

    const controller = new AbortController();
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
    }
  }

  async function loadWithRetry(
    workspaceId: string | undefined,
    partial: boolean,
  ): Promise<BoardPayload> {
    try {
      return await request(workspaceId, partial);
    } catch (err) {
      // Разовая повторная попытка — только при временном сбое (сеть, таймаут,
      // 5xx). Ответ сервера 4xx повтор не изменит.
      if (!isTransientBoardError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      return request(workspaceId, partial);
    }
  }

  // Загрузки в полёте: не больше одного запроса на ключ «доска + режим».
  // Кэша ответов здесь нет (его и не было после отката) - только защита от
  // двух одинаковых запросов, идущих одновременно.
  const inflight = new Map<string, Promise<BoardPayload>>();

  return {
    async load(workspaceId, options) {
      const partial = options?.partial ?? false;
      const force = options?.force ?? false;
      const key = `${workspaceId ?? 'all'}|${partial ? 'partial' : 'full'}`;
      const current = inflight.get(key);
      if (current) {
        // Уже идёт запрос по этой доске: без force присоединяемся к нему,
        // с force - ждём его и делаем новый (данные после мутации должны быть
        // свежими, и два ответа не должны пересекаться).
        if (!force) return current;
        try {
          await current;
        } catch {
          // Текущий запрос упал - начинаем свой, его ошибка не наша.
        }
      }
      const promise = loadWithRetry(workspaceId, partial);
      inflight.set(key, promise);
      try {
        return await promise;
      } finally {
        if (inflight.get(key) === promise) inflight.delete(key);
      }
    },
  };
}

/**
 * Применять ли ответ загрузки к стору.
 *
 * - Ответ по доске, которая уже не активна, к стору не применяется (иначе
 *   поздний ответ или повтор по прежней доске подменил бы задачи новой).
 * - «Узкая» загрузка (partial + workspace) независима.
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
