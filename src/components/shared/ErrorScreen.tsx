'use client';

import React, { useEffect } from 'react';
import { isChunkLoadError } from '@/lib/reloadPolicy';
import { hardReload, requestReload } from '@/lib/hardReload';
import { BUILD_SHA } from '@/lib/buildInfo';

/** Устаревшие чанки после деплоя: у открытой мини-аппы старый HTML, а файлов уже нет. */
export { isChunkLoadError };

/**
 * Экран ошибки приложения. Вместо глухого «Application error: a client-side
 * exception has occurred» показывает текст и верх стека — в Telegram WebView
 * нет консоли, и иначе причину не узнать (достаточно скриншота).
 * Устаревшие чанки после деплоя лечатся одной автоперезагрузкой.
 *
 * ВАЖНО: эта логика лежит в чанке приложения, а чанки после деплоя
 * удаляются. Поэтому основной путь восстановления — inline-скрипт в HTML
 * (src/lib/reloadBootstrap.ts); здесь дубль для случая, когда документ
 * загрузился, а сломался уже лениво загруженный кусок интерфейса.
 */
export function ErrorScreen({ error, reset }: { error: Error & { digest?: string }; reset?: () => void }) {
  useEffect(() => {
    console.error('[app-error]', error);

    if (!isChunkLoadError(error)) return;
    // Общий бюджет попыток: не чаще, чем раз в несколько секунд и не больше
    // лимита за сессию — иначе серия перезагрузок вместо одного спасения.
    requestReload();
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
      <p style={{ fontSize: 11, opacity: 0.6, margin: 0 }}>Сборка: {BUILD_SHA.slice(0, 7)}</p>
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
        {error.name}: {error.message}
        {error.digest ? `\ndigest: ${error.digest}` : ''}
        {'\n'}
        {stack}
      </pre>
      <div style={{ display: 'flex', gap: 8 }}>
        {reset && (
          <button style={button} onClick={() => reset()}>
            Повторить
          </button>
        )}
        <button style={button} onClick={() => hardReload()}>
          Перезагрузить
        </button>
      </div>
    </div>
  );
}
