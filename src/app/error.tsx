'use client';

import { useEffect } from 'react';
import { BUILD_SHA } from '@/lib/buildInfo';
import { reportClientError } from '@/lib/clientErrorReport';

/**
 * ВРЕМЕННЫЙ перехват ошибок рендера (удалить после починки).
 * Next.js по умолчанию показывает «Application error: a client-side exception
 * has occurred» и молчит про причину. Здесь ошибка уходит в серверный лог,
 * а пользователь видит экран с повтором и номером сборки.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportClientError({
      where: 'app/error',
      message: String(error?.message ?? ''),
      stack: String(error?.stack ?? ''),
      digest: error?.digest ?? null,
      href: typeof window !== 'undefined' ? window.location.href : '',
    });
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
        <p
          style={{ color: '#8B8B8B', fontFamily: 'system-ui', fontSize: '12px', marginBottom: '16px' }}
        >
          build {BUILD_SHA.slice(0, 7)}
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
