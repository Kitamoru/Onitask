'use client';

/**
 * Отчёт о состоянии экрана на сервер.
 *
 * Зачем: в Telegram WebView нет консоли, а логи Vercel видят только серверные
 * запросы. Если экран не нарисовался (чёрный экран), без отчёта мы не знаем,
 * что именно застряло: авторизация, первая загрузка данных, пустой ответ или
 * ошибка. Отчёт маленький и без персональных данных.
 *
 * Приёмник — /api/debug/boot (console.info в логи Vercel).
 */

/** Отправить отчёт о состоянии экрана. Ошибка отчёта ничего не ломает. */
export function reportScreenState(payload: Record<string, unknown>): void {
  try {
    if (typeof window === 'undefined') return;
    const body = JSON.stringify({ ...payload, at: Date.now() });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        const blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon('/api/debug/boot', blob)) return;
      } catch {
        /* нет Blob/sendBeacon — уходим на fetch */
      }
    }
    void fetch('/api/debug/boot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* отчёт не критичен */
  }
}
