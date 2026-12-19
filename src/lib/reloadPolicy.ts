// src/lib/reloadPolicy.ts
// Правила «перезагружать ли страницу» — отдельно от React, чтобы их можно
// было проверить исполнением, а не чтением исходника (та же мысль, что в
// src/lib/buildCheck.ts).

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
 * Смена URL (новый search-параметр) — это другой ключ кэша ⇒ документ
 * запрашивается заново и клиент получает свежий бандл.
 */
export const FRESH_PARAM = '_r';

/** URL с параметром-антикэшем: гарантированно новый ключ кэша. */
export function buildFreshUrl(href: string, now: number): string {
  const url = new URL(href);
  url.searchParams.set(FRESH_PARAM, String(now));
  return url.toString();
}

/** URL без параметра-антикэша — чтобы почистить его из адресной строки. */
export function stripFreshParam(href: string): string {
  const url = new URL(href);
  if (!url.searchParams.has(FRESH_PARAM)) return url.toString();
  url.searchParams.delete(FRESH_PARAM);
  return url.toString();
}

/**
 * Перезагружать ли страницу из-за ошибки загрузки чанка.
 *
 * Гонка после деплоя лечится ОДНОЙ перезагрузкой (с обходом кэша), но если
 * чанк всё равно не пришёл — бесконечный релоад только маскирует проблему и
 * раздражает. Поэтому: не чаще раза в минуту, и только для ошибок загрузки
 * чанка (ChunkLoadError и подобные).
 */
export function isChunkLoadError(error: { name?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const text = `${error.name ?? ''} ${error.message ?? ''}`;
  return /ChunkLoadError|Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module/i.test(
    text,
  );
}

export function shouldReloadForChunkError(args: {
  error: { name?: string; message?: string } | null | undefined;
  /** Момент последней перезагрузки (мс), 0 — если перезагрузок не было. */
  lastReloadAt?: number | null;
  now: number;
  /** Окно защиты от петли, мс. */
  windowMs?: number;
}): boolean {
  const { error, lastReloadAt, now } = args;
  const windowMs = args.windowMs ?? 60_000;
  if (!isChunkLoadError(error)) return false;
  const last = Number(lastReloadAt ?? 0);
  if (last && now - last <= windowMs) return false;
  return true;
}
