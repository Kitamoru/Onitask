/**
 * След клиентских переходов — для ответа на вопрос «почему документ загрузился
 * несколько раз за одно открытие».
 *
 * ЗАЧЕМ. По логам Production (21.12.2026) один запуск приложения даёт 2-3
 * документа подряд: первый уходит с экрана через 0,3-2,5 с после готовности
 * (pagehide при visibility=visible), при этом наши пути перезагрузки не
 * срабатывают (attempt=0, отчёта reload нет). Остаются два кандидата:
 *  1) наш собственный клиентский переход деградировал в полную перезагрузку
 *     документа (Next.js делает hard navigation, если переход не удался);
 *  2) документ пересоздала платформа (Telegram/WebView).
 *
 * Этот модуль пишет в окно последние переходы, а inline-скрипт забирает их в
 * отчёт unload — то есть в момент, когда документ умирает. По нему видно,
 * был ли переход за миллисекунды до ухода документа.
 */

/** Ключ в окне, под которым лежит след переходов. */
export const NAV_TRACE_KEY = '__onitask_nav_trace';

/** Сколько последних переходов держим. */
export const NAV_TRACE_MAX = 5;

/** Сколько символов адреса оставляем (адрес с фрагментом Telegram длинный). */
export const NAV_TRACE_URL_MAX = 200;

export interface NavTraceEntry {
  method: 'push' | 'replace';
  /** Адрес без фрагмента (фрагмент отрезан и не нужен для диагностики). */
  url: string;
  at: number;
}

/**
 * Записать клиентский переход. Окно можно передать явно — тогда функция
 * проверяема тестом без подделки глобального окружения.
 */
export function traceNav(method: 'push' | 'replace', url: string, win?: unknown): void {
  try {
    const target =
      win !== undefined
        ? (win as Record<string, unknown> | null | undefined)
        : typeof window === 'undefined'
          ? null
          : (window as unknown as Record<string, unknown>);
    if (!target) return;
    const list = Array.isArray(target[NAV_TRACE_KEY])
      ? (target[NAV_TRACE_KEY] as NavTraceEntry[])
      : [];
    const withoutHash = String(url ?? '').split('#')[0];
    list.push({
      method,
      url: withoutHash.slice(0, NAV_TRACE_URL_MAX),
      at: Date.now(),
    });
    target[NAV_TRACE_KEY] = list.slice(-NAV_TRACE_MAX);
  } catch {
    /* след не критичен — его отсутствие ничего не ломает */
  }
}

/** Прочитать след переходов из окна (для тестов и диагностики). */
export function readNavTrace(win: unknown): NavTraceEntry[] {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return [];
  const list = w[NAV_TRACE_KEY];
  return Array.isArray(list) ? (list as NavTraceEntry[]) : [];
}
