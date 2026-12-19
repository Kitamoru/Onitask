'use client';

import React, { useEffect } from 'react';
import { isChunkLoadError, shouldReloadForChunkError } from '@/lib/reloadPolicy';
import { hardReload } from '@/lib/hardReload';

/** Устаревшие чанки после деплоя: у открытой мини-аппы старый HTML, а файлов уже нет. */
export { isChunkLoadError };

const RELOAD_GUARD_KEY = 'onitask:chunk-reload-at';

/**
 * Экран ошибки приложения. Вместо глухого «Application error: a client-side
 * exception has occurred» показывает текст и верх стека — в Telegram WebView
 * нет консоли, и иначе причину не узнать (достаточно скриншота).
 * Устаревшие чанки после деплоя лечатся одной автоперезагрузкой.
 */
export function ErrorScreen({ error, reset }: { error: Error & { digest?: string }; reset?: () => void }) {
  useEffect(() => {
    console.error('[app-error]', error);

    try {
      const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) ?? 0);
      // Не чаще раза в минуту, чтобы не уйти в цикл перезагрузок.
      if (!shouldReloadForChunkError({ error, lastReloadAt: last, now: Date.now() })) {
        return;
      }
      sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
      // Именно hardReload, а не location.reload(): WebView (Telegram) может
      // снова отдать из кэша тот же устаревший HTML — тогда клиент уйдёт в
      // цикл «несколько загрузок подряд → чёрный экран».
      hardReload();
    } catch {
      /* sessionStorage недоступен — просто покажем экран ошибки */
    }
  }, [error]);

  const stack = (error.stack ?? '').split('\n').slice(0, 8).join('\n');
  const button: React.CSSProperties = {
    fontFamily: 'system-ui',
    fontSize: 14,
    padding: '8px 16px',
    borderRadius: 8,
    border: 'none',
    cursor: 'pointer',
    fontWeight: 600,
    backgroundColor: '#F59E0B',
    color: '#0A0A0A',
  };

  return (
    <div
      style={{
        minHeight: '100dvh',
        backgroundColor: '#0A0A0A',
        color: '#E5E5E5',
        fontFamily: 'system-ui',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        gap: 12,
        textAlign: 'center',
      }}
    >
      <p style={{ color: '#EF4444', margin: 0 }}>Что-то пошло не так</p>
      <pre
        style={{
          maxWidth: '100%',
          margin: 0,
          fontSize: 11,
          textAlign: 'left',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          opacity: 0.8,
        }}
      >
        {`${error.name}: ${error.message}${error.digest ? `\ndigest: ${error.digest}` : ''}\n${stack}`}
      </pre>
      <div style={{ display: 'flex', gap: 8 }}>
        {reset && (
          <button style={button} onClick={() => reset()}>
            Повторить
          </button>
        )}
        <button style={button} onClick={() => window.location.reload()}>
          Перезагрузить
        </button>
      </div>
    </div>
  );
}
