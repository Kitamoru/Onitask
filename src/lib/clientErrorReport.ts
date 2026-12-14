'use client';

import { BUILD_SHA } from '@/lib/buildInfo';

/**
 * ВРЕМЕННЫЙ отчёт о клиентской ошибке (удалить после починки).
 *
 * sendBeacon/keepalive — обычный fetch теряется, если Next.js успевает
 * перезагрузить страницу после необработанной ошибки: отчёт уходит, но не
 * доезжает.
 */
export function reportClientError(payload: Record<string, unknown>): void {
  const body = JSON.stringify({ build: BUILD_SHA, ...payload });
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon('/api/diag/client-error', body);
      return;
    }
  } catch {
    /* переходим к fetch */
  }
  try {
    void fetch('/api/diag/client-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* диагностика не должна ломать приложение */
  }
}
