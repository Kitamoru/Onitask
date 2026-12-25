/**
 * Управление экранной клавиатурой Telegram WebView.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. BottomSheet уже умел снимать фокус и вызывать
 * Telegram.WebApp.hideKeyboard() при закрытии шторки, но при ОТКРЫТИИ задачи
 * из поиска поле поиска ещё в фокусе. На мобильных WebView клавиатура
 * закрывается уже после старта анимации шторки: viewportHeight растёт,
 * BottomSheet пересчитывает max-height, и шторка «прыгает» по высоте. При
 * повторном клике из выдачи клавиатура уже закрыта — поэтому эффект только
 * при первом открытии из поиска.
 */

/** Как в AiTaskCreator: клавиатура сжимает viewport минимум на ~250–350px. */
const KEYBOARD_MIN_DELTA_PX = 120;
const KEYBOARD_HIDE_TIMEOUT_MS = 280;

interface TelegramWebAppKeyboardLike {
  viewportHeight?: number;
  viewportStableHeight?: number;
  hideKeyboard?: () => void;
  onEvent?: (name: string, cb: () => void) => void;
  offEvent?: (name: string, cb: () => void) => void;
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

function isKeyboardOpen(tg: TelegramWebAppKeyboardLike | null): boolean {
  if (!tg) return false;
  const vh = typeof tg.viewportHeight === 'number' ? tg.viewportHeight : 0;
  const stable =
    typeof tg.viewportStableHeight === 'number' ? tg.viewportStableHeight : 0;
  return vh > 0 && stable > 0 && stable - vh > KEYBOARD_MIN_DELTA_PX;
}

/**
 * Закрыть клавиатуру и вызвать callback, когда viewport стабилизируется.
 *
 * Если клавиатуры нет (десктоп/вне Telegram) — callback вызывается сразу.
 * Если открыта — ждём viewportChanged с нормальным viewportHeight (или
 * таймаут), чтобы шторка открылась уже в финальном размере и не прыгала.
 */
export function dismissKeyboardThen(callback: () => void): void {
  const tg = getTelegramWebApp();
  const hadKeyboard = isKeyboardOpen(tg);
  dismissKeyboard();
  if (!hadKeyboard || !tg?.onEvent) {
    callback();
    return;
  }

  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    try {
      tg.offEvent?.('viewportChanged', onViewportChanged);
    } catch {
      /* ignore */
    }
    callback();
  };
  const onViewportChanged = () => {
    if (!isKeyboardOpen(tg)) finish();
  };
  timer = setTimeout(finish, KEYBOARD_HIDE_TIMEOUT_MS);
  try {
    tg.onEvent('viewportChanged', onViewportChanged);
  } catch {
    finish();
  }
}
