/**
 * Счётчики загрузки доски в одном документе (волна В0: инструментация).
 *
 * Зачем: в Telegram WebView нет консоли, а логи Vercel видят только серверные
 * запросы. Без этих чисел нельзя отличить «доска пустая мигнула» от «доска
 * сразу с данными» и подтвердить или опровергнуть гипотезу о пустом кадре.
 *
 * Модуль ничего не меняет в поведении приложения: только считает и отдаёт
 * снимок для отчёта на /api/debug/boot.
 *
 * Счётчики живут в памяти модуля: модуль перезагружается вместе с документом,
 * поэтому каждый документ считает с нуля - ровно то, что нужно.
 */

export interface BoardBootMetrics {
  /** Сколько попыток загрузки доски было в этом документе. */
  boardLoads: number;
  /** Сколько из них начались, когда `initData` уже был в наличии. */
  loadsWithInitData: number;
  /** Был ли `initData` на первой попытке (null - попыток ещё не было). */
  firstLoadHadInitData: boolean | null;
  /** Сколько раз доска была нарисована, но карточек в ней не было. */
  emptyFrames: number;
  /** Момент первой попытки загрузки, мс. */
  firstLoadAt: number | null;
  /** Момент, когда на экране впервые появились данные, мс. */
  firstPaintAt: number | null;
  /** Откуда пришли первые данные на экране: сеть или снимок доски (В3). */
  paintSource: 'network' | 'snapshot' | null;
  /** Возраст снимка в момент первой отрисовки, мс (null — данные из сети). */
  snapshotAgeMs: number | null;
  /** Момент, когда на экране появились данные ИЗ СЕТИ, мс. */
  networkPaintAt: number | null;
  /** Сколько раз снимок доски успешно записан в хранилище. */
  snapshotWrites: number;
  /** Сколько раз запись снимка не удалась (квота или размер). */
  snapshotWriteFails: number;
}

export function createBoardBootMetrics(): BoardBootMetrics {
  return {
    boardLoads: 0,
    loadsWithInitData: 0,
    firstLoadHadInitData: null,
    emptyFrames: 0,
    firstLoadAt: null,
    firstPaintAt: null,
    paintSource: null,
    snapshotAgeMs: null,
    networkPaintAt: null,
    snapshotWrites: 0,
    snapshotWriteFails: 0,
  };
}

let metrics: BoardBootMetrics = createBoardBootMetrics();

/** Сбросить счётчики (используется в тестах). */
export function resetBoardBootMetrics(): void {
  metrics = createBoardBootMetrics();
}

/**
 * Отметить попытку загрузки доски.
 *
 * `hadInitData` - был ли `initData` в наличии в момент попытки. Именно это
 * различает «первое открытие» (initData уже есть) и «повторное открытие»
 * (авторизация из кэша пришла раньше initData) - по этому полю проверяется
 * гипотеза о пустом кадре.
 */
export function noteBoardLoadAttempt(hadInitData: boolean, now: number = Date.now()): void {
  metrics.boardLoads += 1;
  if (hadInitData) metrics.loadsWithInitData += 1;
  if (metrics.firstLoadHadInitData === null) {
    metrics.firstLoadHadInitData = hadInitData;
    metrics.firstLoadAt = now;
  }
}

/** Доска нарисована, но карточек в ней нет - «пустой кадр». */
export function noteEmptyFrame(): void {
  metrics.emptyFrames += 1;
}

/**
 * Данные впервые появились на экране.
 *
 * source — откуда пришли данные: из сети или из снимка доски (В3).
 * snapshotAgeMs — возраст снимка в момент отрисовки.
 */
export function noteDataPaint(
  now: number = Date.now(),
  source?: 'network' | 'snapshot',
  snapshotAgeMs?: number | null,
): void {
  if (metrics.firstPaintAt === null) metrics.firstPaintAt = now;
  if (metrics.paintSource === null && source) metrics.paintSource = source;
  if (metrics.snapshotAgeMs === null && snapshotAgeMs !== undefined) {
    metrics.snapshotAgeMs = snapshotAgeMs;
  }
}

/** Данные из сети появились на экране (после снимка - отдельный момент). */
export function noteNetworkPaint(now: number = Date.now()): void {
  if (metrics.networkPaintAt === null) metrics.networkPaintAt = now;
}

/** Результат записи снимка доски в хранилище. */
export function noteSnapshotWrite(ok: boolean): void {
  if (ok) metrics.snapshotWrites += 1;
  else metrics.snapshotWriteFails += 1;
}

/** Снимок счётчиков для отчёта на сервер. */
export function boardBootMetricsSnapshot(): BoardBootMetrics & {
  /** От первой попытки загрузки до появления данных на экране, мс. */
  loadToPaintMs: number | null;
  /** От первой попытки загрузки до появления данных ИЗ СЕТИ, мс. */
  networkLoadToPaintMs: number | null;
} {
  return {
    ...metrics,
    loadToPaintMs:
      metrics.firstLoadAt !== null && metrics.firstPaintAt !== null
        ? metrics.firstPaintAt - metrics.firstLoadAt
        : null,
    networkLoadToPaintMs:
      metrics.firstLoadAt !== null && metrics.networkPaintAt !== null
        ? metrics.networkPaintAt - metrics.firstLoadAt
        : null,
  };
}