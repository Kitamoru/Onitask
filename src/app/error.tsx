'use client';

import { useEffect } from 'react';

/**
 * ВРЕМЕННЫЙ перехват ошибок рендера (удалить после починки).
 * Next.js по умолчанию показывает «Application error: a client-side
 * exception has occurred» и молчит про причину. Здесь ошибка уходит
 * в серверный лог, а пользователь видит понятный экран с повтором.
 */
export default function AppError({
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
          where: 'app/error',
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
    <div
      className="flex flex-col items-center justify-center h-full min-h-dvh px-4"
      style={{ backgroundColor: '#0A0A0A' }}
    >
      <div className="text-center max-w-sm">
        <p
          style={{ color: '#EF4444', fontFamily: 'system-ui', marginBottom: '16px' }}
        >
          Ошибка загрузки доски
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
    </div>
  );
}
