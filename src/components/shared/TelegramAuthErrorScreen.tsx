'use client';

import { hardReload } from '@/lib/hardReload';

/**
 * TelegramAuthErrorScreen — экран, когда приложение открыли не из Telegram
 * или авторизация не прошла.
 *
 * Раньше жил в корневом экране (/). С волной В5 корневой экран — это доска,
 * поэтому экран вынесен в отдельный компонент и показывается на доске.
 */
export function TelegramAuthErrorScreen({
  error,
  launchError,
}: {
  /** Текст ошибки авторизации из useTelegramAuth (null — ошибки нет). */
  error?: string | null;
  /** Deep link на задачу не найден или нет доступа. */
  launchError?: boolean;
}) {
  if (launchError) {
    return (
      <div
        className="flex items-center justify-center h-tg-screen p-4"
        style={{ backgroundColor: '#0A0A0A' }}
      >
        <p className="text-center max-w-sm text-base text-text">
          Задача не найдена или нет доступа
        </p>
      </div>
    );
  }

  if (!error) return null;

  const isNotInTwa = error === 'not_in_twa';
  const isSdkUnavailable = error === 'sdk_unavailable';
  const is401 = error.startsWith('401:');
  const is500 = error.startsWith('500:');

  let message: string;
  if (isNotInTwa) {
    message = 'Откройте приложение через Telegram Web App';
  } else if (isSdkUnavailable) {
    message = 'Telegram не успел загрузиться. Проверьте интернет и попробуйте ещё раз.';
  } else if (is401) {
    message = 'Сессия истекла. Откройте приложение заново через Telegram.';
  } else if (is500) {
    message = 'Сервер временно недоступен. Попробуйте позже.';
  } else {
    message = 'Ошибка инициализации. Попробуйте перезагрузить.';
  }

  return (
    <div
      className="flex items-center justify-center h-tg-screen p-4"
      style={{ backgroundColor: '#0A0A0A' }}
    >
      <div className="text-center max-w-sm">
        <p
          style={{
            color: '#EF4444',
            fontFamily: "var(--font-family-display, system-ui, sans-serif)",
            fontSize: '16px',
            lineHeight: '24px',
            fontWeight: '500',
            marginBottom: '16px',
          }}
        >
          {message}
        </p>
        {!isNotInTwa && (
          <button
            onClick={() => hardReload()}
            style={{
              fontFamily: "var(--font-family-base, system-ui, sans-serif)",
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
        )}
      </div>
    </div>
  );
}
