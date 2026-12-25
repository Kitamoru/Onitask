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
 *
 * ВАЖНО ПРО ТАЙМИНГ. Telegram присылает viewportChanged с ФИНАЛЬНЫМ
 * viewportHeight ещё до завершения визуальной анимации клавиатуры (см.
 * комментарий в BottomSheet), поэтому ждать только этого события нельзя —
 * шторка стартует, пока клавиатура ещё физически уезжает. Здесь используется
 * явный опрос: закрытие считаем завершённым не раньше минимальной длительности
 * анимации и когда и telegram-viewport, и visualViewport стабильны.
 */

import { traceKeyboard, flushKeyboardTrace } from './keyboardTrace';

/** Как в AiTaskCreator: клавиатура сжимает viewport минимум на ~250–350px. */
const KEYBOARD_MIN_DELTA_PX = 120;
/** Минимальная длительность закрытия клавиатуры (iOS/Android ~200–280 мс). */
const KEYBOARD_CLOSE_MIN_MS = 240;
/** Верхний предел ожидания: даже если клиент не сообщает высоты — откроем. */
const KEYBOARD_CLOSE_MAX_MS = 480;
/** Шаг опроса viewport во время закрытия клавиатуры. */
const KEYBOARD_POLL_MS = 30;

const MOBILE_PLATFORMS = new Set(['ios', 'android', 'android_x']);

interface TelegramWebAppKeyboardLike {
  platform?: string;
  version?: string;
  viewportHeight?: number;
  viewportStableHeight?: number;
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

function getVisualViewportHeight(): number | null {
  if (typeof window === 'undefined') return null;
  const vv = window.visualViewport;
  if (!vv || typeof vv.height !== 'number' || !Number.isFinite(vv.height)) return null;
  return vv.height;
}

function isEditableFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const ae = document.activeElement as HTMLElement | null;
  if (!ae) return false;
  const tag = ae.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(ae.isContentEditable);
}

function isMobilePlatform(tg: TelegramWebAppKeyboardLike | null): boolean {
  return Boolean(tg?.platform && MOBILE_PLATFORMS.has(tg.platform.toLowerCase()));
}

/**
 * Клавиатура открыта по данным viewport.
 *
 * Два независимых признака:
 *  - Telegram: viewportStableHeight (без клавиатуры) минус viewportHeight;
 *  - браузер: window.innerHeight минус visualViewport.height (iOS WKWebView).
 */
function isKeyboardOpen(tg: TelegramWebAppKeyboardLike | null): boolean {
  const vh = typeof tg?.viewportHeight === 'number' ? tg.viewportHeight : 0;
  const stable =
    typeof tg?.viewportStableHeight === 'number' ? tg.viewportStableHeight : 0;
  if (vh > 0 && stable > 0 && stable - vh > KEYBOARD_MIN_DELTA_PX) return true;
  if (typeof window !== 'undefined' && window.visualViewport) {
    const vvH = getVisualViewportHeight();
    const innerH = typeof window.innerHeight === 'number' ? window.innerHeight : 0;
    if (vvH !== null && innerH > 0 && innerH - vvH > KEYBOARD_MIN_DELTA_PX) return true;
  }
  return false;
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

function snapshot(tg: TelegramWebAppKeyboardLike | null): Record<string, unknown> {
  return {
    platform: tg?.platform ?? null,
    tgVersion: tg?.version ?? null,
    vh: tg?.viewportHeight ?? null,
    stable: tg?.viewportStableHeight ?? null,
    vv: getVisualViewportHeight(),
    innerH: typeof window !== 'undefined' ? window.innerHeight : null,
    active: typeof document !== 'undefined' ? document.activeElement?.tagName ?? null : null,
  };
}

/**
 * Закрыть клавиатуру и вызвать callback, когда она реально закрыта.
 *
 * Если клавиатуры нет (десктоп/вне Telegram) — callback вызывается сразу.
 * Если открыта — опрашиваем viewport: ждём не меньше KEYBOARD_CLOSE_MIN_MS,
 * пока Telegram-viewport закроется и visualViewport стабилизируется (2
 * одинаковых замера подряд), с потолком KEYBOARD_CLOSE_MAX_MS.
 */
export function dismissKeyboardThen(callback: () => void): void {
  const tg = getTelegramWebApp();
  const activeEditable = isEditableFocused();
  const knownKeyboardOpen = isKeyboardOpen(tg);
  // На мобильном Telegram фокус в поле — достаточный признак клавиатуры, даже
  // если конкретный клиент не отдаёт разницу высот viewport.
  const hadKeyboard = knownKeyboardOpen || (activeEditable && isMobilePlatform(tg));

  traceKeyboard('keyboard:dismiss:start', {
    ...snapshot(tg),
    activeEditable,
    knownKeyboardOpen,
    hadKeyboard,
  });

  dismissKeyboard();
  traceKeyboard('keyboard:dismiss:called', snapshot(tg));

  if (!hadKeyboard) {
    traceKeyboard('keyboard:skip-wait', snapshot(tg));
    callback();
    return;
  }

  const startedAt = Date.now();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastVv: number | null = getVisualViewportHeight();
  let stableSamples = 0;

  const finish = (reason: string) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    traceKeyboard('keyboard:closed', {
      reason,
      elapsedMs: Date.now() - startedAt,
      ...snapshot(tg),
    });
    flushKeyboardTrace({ elapsedMs: Date.now() - startedAt, reason });
    callback();
  };

  const tick = () => {
    if (finished) return;
    const elapsed = Date.now() - startedAt;
    const keyboardOpen = isKeyboardOpen(tg);
    const vv = getVisualViewportHeight();
    if (vv !== null) {
      if (lastVv !== null && Math.abs(vv - lastVv) < 0.5) stableSamples += 1;
      else stableSamples = 0;
      lastVv = vv;
    }
    const visualStable = vv === null || stableSamples >= 2;
    if (elapsed >= KEYBOARD_CLOSE_MIN_MS && !keyboardOpen && visualStable) {
      finish('viewport-stable');
      return;
    }
    if (elapsed >= KEYBOARD_CLOSE_MAX_MS) {
      finish('timeout');
      return;
    }
    timer = setTimeout(tick, KEYBOARD_POLL_MS);
  };

  timer = setTimeout(tick, KEYBOARD_POLL_MS);
}
