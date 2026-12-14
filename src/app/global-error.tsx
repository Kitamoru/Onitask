'use client';

import { useEffect } from 'react';
import { BUILD_SHA } from '@/lib/buildInfo';
import { shouldReloadForBuild } from '@/lib/buildCheck';

const RELOAD_FLAG = 'onitask_reload_for_build';

/**
 * Граница ошибок верхнего уровня (падение в layout, например в DataProvider).
 * Ведёт себя так же, как app/error.tsx: понятный экран и перезагрузка,
 * если падение вызвано устаревшим бандлом.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    const checkBuild = async () => {
      try {
        const res = await fetch('/api/build', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { build?: string };
        const serverBuild = typeof data?.build === 'string' ? data.build : '';
        const alreadyReloadedFor = sessionStorage.getItem(RELOAD_FLAG);
        if (!shouldReloadForBuild({ clientBuild: BUILD_SHA, serverBuild, alreadyReloadedFor })) return;
        sessionStorage.setItem(RELOAD_FLAG, serverBuild);
        window.location.reload();
      } catch {
        /* сеть недоступна — показываем экран с повтором */
      }
    };
    void checkBuild();
  }, []);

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
