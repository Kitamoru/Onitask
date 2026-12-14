'use client';

import { useEffect } from 'react';
import { BUILD_SHA } from '@/lib/buildInfo';
import { shouldReloadForBuild } from '@/lib/buildCheck';

const RELOAD_FLAG = 'onitask_reload_for_build';

/**
 * Граница ошибок приложения.
 *
 * Next.js по умолчанию показывает «Application error: a client-side exception
 * has occurred» и больше ничего. Здесь — понятный экран и, главное,
 * автовосстановление: если падение вызвано устаревшим бандлом (после деплоя
 * чанги прежней сборки удалены, и их загрузка падает с 404), сервер уже
 * отдаёт новую сборку — страница просто перезагружается на ней.
 */
export default function AppError({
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
        // Уже перезагружались на этой сборке — второй раз не грузим,
        // иначе получим петлю перезагрузок.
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
