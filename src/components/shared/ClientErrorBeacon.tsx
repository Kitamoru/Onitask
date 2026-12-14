'use client';

import { useEffect } from 'react';

/**
 * ВРЕМЕННЫЙ перехват ошибок вне React-дерева (удалить после починки):
 * необработанные rejected-промисы и ошибки в обработчиках не доходят до
 * error-boundary и в Telegram WebView их не видно. Сюда же падает информация
 * об ошибке рендера, если граница не сработала.
 */
export function ClientErrorBeacon() {
  useEffect(() => {
    const report = (kind: string, detail: Record<string, unknown>) => {
      try {
        void fetch('/api/diag/client-error', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            where: kind,
            href: window.location.href,
            ...detail,
          }),
        }).catch(() => {});
      } catch {
        /* диагностика не должна ломать приложение */
      }
    };

    const onError = (event: ErrorEvent) => {
      report('window.error', {
        message: String(event.message ?? ''),
        stack: String(event.error?.stack ?? ''),
        source: String(event.filename ?? ''),
        line: event.lineno ?? null,
      });
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason as unknown;
      report('window.unhandledrejection', {
        message: String(reason instanceof Error ? reason.message : reason),
        stack: String(reason instanceof Error ? reason.stack : ''),
      });
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  return null;
}
