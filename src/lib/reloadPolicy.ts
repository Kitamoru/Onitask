// src/lib/reloadPolicy.ts
// Правила «перезагружать ли страницу» — отдельно от React и от inline-скрипта,
// чтобы их можно было проверить исполнением, а не чтением исходника.

/**
 * Параметр-«антикэш» для перезагрузки.
 *
 * ПОЧЕМУ НЕ reload(): window.location.reload() перезапрашивает документ, но
 * WebView (Telegram TWA, встроенный браузер Android) может отдать из своего
 * кэша ТОТ ЖЕ устаревший HTML. Тогда приложение снова грузит старые чанки —
 * их уже удалили после деплоя (404 → «Failed to fetch dynamically imported
 * module») — и уходит в цикл перезагрузок: пользователь видит несколько
 * загрузок подряд и в итоге чёрный экран ошибки.
 *
 * Смена URL (новый search-параметр) — это другой ключ кэша браузера ⇒
 * документ запрашивается заново и клиент получает свежий бандл.
 */
export const FRESH_PARAM = '_r';

/**
 * Единый счётчик перезагрузок в sessionStorage.
 *
 * Раньше у каждого механизма был свой ключ (чанковая ошибка / сторож
 * сборки), из-за чего одна и та же поломка могла вызвать несколько
 * перезагрузок подряд — это и выглядело как «приложение грузится несколько
 * раз подряд». Теперь запись одна: кто первым начал перезагрузку, тот и
 * сдвинул счётчик, остальные видят окно и молчат.
 */
export const RELOAD_AT_KEY = 'onitask:reload-at';
export const RELOAD_COUNT_KEY = 'onitask:reload-n';

/**
 * Ключ для пометки «уже перезагружались под эту серверную сборку».
 *
 * Повторная перезагрузка на ту же сборку бессмысленна: если HTML всё ещё
 * старый, значит его отдаёт кэш, и второй заход ничего не изменит. Это
 * ровно тот случай, который раньше давал бесконечную перезагрузку.
 */
export const RELOAD_FOR_BUILD_KEY = 'onitask:reload-for-build';

/** Минимальный интервал между перезагрузками, мс. */
export const RELOAD_MIN_GAP_MS = 3_000;

/** Максимум перезагрузок подряд за одну сессию (защита от петли). */
export const RELOAD_MAX_ATTEMPTS = 3;

/** Состояние счётчика перезагрузок. */
export interface ReloadState {
  /** Момент последней перезагрузки (мс), 0 — если перезагрузок не было. */
  lastReloadAt: number;
  /** Сколько перезагрузок уже было в этой сессии. */
  attempts: number;
}

/** Минимальный интерфейс sessionStorage, нужный правилам. */
export interface ReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Прочитать состояние счётчика. Если хранилище недоступно (приватный режим,
 * ограничения WebView) — считаем, что перезагрузок не было.
 */
export function readReloadState(storage: ReloadStorage | null | undefined): ReloadState {
  try {
    const at = Number(storage?.getItem(RELOAD_AT_KEY) ?? 0);
    const n = Number(storage?.getItem(RELOAD_COUNT_KEY) ?? 0);
    return {
      lastReloadAt: Number.isFinite(at) ? at : 0,
      attempts: Number.isFinite(n) ? n : 0,
    };
  } catch {
    return { lastReloadAt: 0, attempts: 0 };
  }
}

/** Зафиксировать попытку перезагрузки. */
export function markReloadAttempt(
  storage: ReloadStorage | null | undefined,
  now: number,
): void {
  try {
    const state = readReloadState(storage);
    storage?.setItem(RELOAD_AT_KEY, String(now));
    storage?.setItem(RELOAD_COUNT_KEY, String(state.attempts + 1));
  } catch {
    /* хранилище недоступно — перезагрузка всё равно произойдёт */
  }
}

/**
 * Разрешить ли очередную перезагрузку.
 *
 * Две причины отказать:
 *  — прошло меньше RELOAD_MIN_GAP_MS после последней (иначе клиент
 *    перезагружается много раз подряд и это выглядит как зацикливание);
 *  — уже исчерпан лимит попыток (тогда показываем экран ошибки, чтобы
 *    пользователь мог перезагрузить вручную).
 */
export function shouldReloadWithinWindow(args: {
  /** Момент последней перезагрузки (мс), 0 — если перезагрузок не было. */
  lastReloadAt?: number | null;
  /** Сколько перезагрузок уже было в этой сессии. */
  attempts?: number | null;
  now: number;
  minGapMs?: number;
  maxAttempts?: number;
}): boolean {
  const minGap = args.minGapMs ?? RELOAD_MIN_GAP_MS;
  const maxAttempts = args.maxAttempts ?? RELOAD_MAX_ATTEMPTS;
  const last = Number(args.lastReloadAt ?? 0);
  const attempts = Number(args.attempts ?? 0);
  if (attempts >= maxAttempts) return false;
  if (last && args.now - last < minGap) return false;
  return true;
}

/** URL с параметром-антикэшем: гарантированно новый ключ кэша. */
export function buildFreshUrl(href: string, now: number): string {
  const url = new URL(href);
  url.searchParams.set(FRESH_PARAM, String(now));
  return url.toString();
}

/**
 * Ошибка загрузки чанка — признак устаревшего бандла.
 *
 * Next.js при удалённом чанке отдаёт TypeError с текстом «Failed to fetch
 * dynamically imported module», в dev — ChunkLoadError.
 */
export function isChunkLoadError(error: { name?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const text = `${error.name ?? ''} ${error.message ?? ''}`;
  return /ChunkLoadError|Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module/i.test(
    text,
  );
}
