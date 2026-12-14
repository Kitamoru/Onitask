'use client';

import { useEffect } from 'react';

/**
 * ВРЕМЕННЫЙ перехват ошибок верхнего уровня (удалить после починки):
 * падение в layout (например, в DataProvider) иначе не попадает ни в один
 * серверный лог.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    try {
      void fetch('/api/diag/client-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          where: 'app/global-error',
          message: String(error?.message ?? ''),
          stack: String(error?.stack ?? ''),
          digest: error?.digest ?? null,
          href: typeof window !== 'undefined' ? window.location.href : '',
        }),
      }).catch(() => {});
    } catch {
      /* диагностика не должна ломать страницу */
    }
  }, [error]);

  return (
    <html lang="ru">
      <body
        className="flex min-h-dvh flex-col items-center justify-center bg-primary-dark px-4 text-text-primary"
        style={{ backgroundColor: '#0A0A0A' }}
      >
        <div className="text-center max-w-sm">
          <p
            style={{ color: '#EF4444', fontFamily: 'system-ui', marginBottom: '16px' }}
          >
            Ошибка приложения
          </p>
          <button
            onClick={() => reset()}
            style={{
              fontFamily: 'system-ui',
              fontSize: '14px',
              padding: '8px 16px',
              borderRadius: '8px',
              backgroundColor: '#F59E0B',
              color: '#0A0A0A',
              border: 'none',
              cursor: 'pointer',
              fontWeight: '600',
            }}
          >
            Повторить
          </button>
        </div>
      </body>
    </html>
  );
}
