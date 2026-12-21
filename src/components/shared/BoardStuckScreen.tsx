'use client';

import React from 'react';
import { hardReload } from '@/lib/hardReload';

/**
 * Доска не загрузилась за разумное время.
 *
 * ЗАЧЕМ. Раньше в этом состоянии пользователь видел бесконечный тёмный экран
 * с логотипом загрузчика и без единой надписи — «чёрный экран без надписей»
 * (жалоба владельца 21.12.2026). Экран загрузки намеренно сделан без текста,
 * поэтому застревание на нём неотличимо от пустоты.
 *
 * Теперь застревание всегда заканчивается сообщением и кнопками.
 */
export function BoardStuckScreen({ onRetry }: { onRetry: () => void }) {
  const buttonStyle: React.CSSProperties = {
    padding: '12px 18px',
    borderRadius: 12,
    border: '1px solid #2A2A2A',
    background: '#141414',
    color: '#FAFAFA',
    fontSize: 14,
    fontFamily: 'system-ui',
    cursor: 'pointer',
  };

  return (
    <div
      className="flex flex-col items-center justify-center h-full min-h-dvh gap-4 px-4"
      style={{ backgroundColor: '#0A0A0A' }}
    >
      <p
        style={{
          color: '#FAFAFA',
          fontSize: 16,
          fontWeight: 600,
          fontFamily: 'system-ui',
          margin: 0,
          textAlign: 'center',
        }}
      >
        Доска не загрузилась
      </p>
      <p
        style={{
          color: '#8B8B8B',
          fontSize: 13,
          fontFamily: 'system-ui',
          margin: 0,
          textAlign: 'center',
          maxWidth: 320,
        }}
      >
        Попробуйте ещё раз. Если не поможет — перезагрузите приложение.
      </p>
      <div className="flex flex-col gap-2 w-full" style={{ maxWidth: 320 }}>
        <button type="button" onClick={onRetry} style={buttonStyle}>
          Повторить
        </button>
        <button type="button" onClick={() => hardReload()} style={buttonStyle}>
          Перезагрузить приложение
        </button>
      </div>
    </div>
  );
}
