'use client';

import { useEffect } from 'react';
import { BUILD_SHA } from '@/lib/buildInfo';
import { reportClientError } from '@/lib/clientErrorReport';

/**
 * ВРЕМЕННЫЙ перехват клиентских ошибок (удалить после починки).
 *
 * Heartbeat каждые 10 с показывает, жив ли бандл после падения и какая
 * именно сборка работает у пользователя (после деплоя старый WebView может
 * держать прежний бандл — по симптому это не отличить).
 */
export function ClientErrorBeacon() {
  useEffect(() => {
    const now = () => Math.floor(Date.now() / 1000);

    reportClientError({ ev: 'mount', href: window.location.href, t: now() });

    const onError = (event: ErrorEvent) => {
      reportClientError({
        ev: 'error',
        message: String(event.message ?? ''),
        stack: String(event.error?.stack ?? ''),
        source: String(event.filename ?? ''),
        line: event.lineno ?? null,
        href: window.location.href,
      });
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason as unknown;
      reportClientError({
        ev: 'rejection',
        message: String(reason instanceof Error ? reason.message : reason),
        stack: String(reason instanceof Error ? reason.stack : ''),
        href: window.location.href,
      });
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);

    const beat = setInterval(() => {
      reportClientError({ ev: 'hb', href: window.location.href, t: now() });
    }, 10_000);

    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      clearInterval(beat);
    };
  }, []);

  return null;
}
