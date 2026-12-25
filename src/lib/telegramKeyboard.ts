/**
 * Управление экранной клавиатурой Telegram WebView.
 *
 * Снимает фокус с активного поля и просит Telegram скрыть клавиатуру. Раньше
 * здесь был ещё и polling-ожидатель закрытия (dismissKeyboardThen): он
 * задерживал открытие шторки на 240–480 мс, и это ощущалось как лаг. Теперь
 * шторка открывается сразу, а её высота не зависит от анимации клавиатуры
 * (см. src/lib/sheetViewport.ts и BottomSheet).
 */

interface TelegramWebAppKeyboardLike {
  hideKeyboard?: () => void;
}

function getTelegramWebApp(): TelegramWebAppKeyboardLike | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as unknown as {
      Telegram?: { WebApp?: TelegramWebAppKeyboardLike };
    }).Telegram?.WebApp ?? null
  );
}

/** Снимает фокус с поля ввода и просит Telegram скрыть клавиатуру. */
export function dismissKeyboard(): void {
  if (typeof document !== 'undefined') {
    const ae = document.activeElement as HTMLElement | null;
    const tag = ae?.tagName;
    if (ae && (tag === 'INPUT' || tag === 'TEXTAREA' || ae.isContentEditable)) {
      try {
        ae.blur();
      } catch {
        /* ignore */
      }
    }
  }
  try {
    getTelegramWebApp()?.hideKeyboard?.();
  } catch {
    /* клиент не поддерживает */
  }
}
