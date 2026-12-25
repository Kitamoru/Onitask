/**
 * Чистая логика высоты BottomSheet относительно клавиатуры.
 *
 * ПРОБЛЕМА. Шторка задачи, открытая из поиска при открытой клавиатуре,
 * открывалась в два движения: стартовала с max-height, посчитанным по сжатому
 * viewportHeight, а после закрытия клавиатуры Telegram присылал новый
 * viewportHeight, и шторка резко дорастала сверху. Таймерная «заморозка» высоты
 * на 320 мс не помогала: она истекала посреди анимации клавиатуры, а ожидание
 * закрытия в TaskSearch добавляло заметную задержку перед открытием.
 *
 * РЕШЕНИЕ. Если в момент открытия клавиатура ещё открыта, шторка сразу берёт
 * полную высоту (fullHeight — максимум, виденный до клавиатуры для текущей
 * ориентации) и ждёт, пока клавиатура реально закроется. Пока ждёт — события
 * viewportChanged игнорируются, поэтому высота не меняется. Когда клавиатура
 * закрылась, шторка уже нужной высоты. Если же клавиатура открывается ПОСЛЕ
 * открытия шторки (поле ввода внутри шторки), шторка обычно сжимается под неё.
 */

export interface ViewportMetrics {
  viewportHeight: number;
  viewportStableHeight: number;
  /** Максимум высоты без клавиатуры для текущей ориентации (0 — ещё неизвестен). */
  fullHeight: number;
  innerHeight: number;
}

/** Порог, как в AiTaskCreator: клавиатура сжимает вьюпорт на 250–350px. */
export const KEYBOARD_MIN_DELTA_PX = 120;

function positive(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function isKeyboardLikelyOpen(metrics: ViewportMetrics): boolean {
  const full = positive(metrics.fullHeight);
  const vh = positive(metrics.viewportHeight);
  const stable = positive(metrics.viewportStableHeight);
  if (full > 0 && vh > 0 && full - vh > KEYBOARD_MIN_DELTA_PX) return true;
  if (stable > 0 && vh > 0 && stable - vh > KEYBOARD_MIN_DELTA_PX) return true;
  return false;
}

export interface SheetHeightPlan {
  height: number;
  waitingForKeyboardClose: boolean;
}

export function initialSheetHeight(metrics: ViewportMetrics): SheetHeightPlan {
  const vh = positive(metrics.viewportHeight);
  const stable = positive(metrics.viewportStableHeight);
  const inner = positive(metrics.innerHeight);
  const fallback = vh || stable || inner;
  const full = positive(metrics.fullHeight) || Math.max(stable, vh) || fallback;
  if (isKeyboardLikelyOpen(metrics)) {
    return { height: Math.max(full, fallback), waitingForKeyboardClose: true };
  }
  return { height: fallback, waitingForKeyboardClose: false };
}

export function nextSheetHeight(
  metrics: ViewportMetrics,
  waitingForKeyboardClose: boolean,
): SheetHeightPlan {
  const vh = positive(metrics.viewportHeight);
  const stable = positive(metrics.viewportStableHeight);
  const inner = positive(metrics.innerHeight);
  const current = vh || stable || inner;

  if (waitingForKeyboardClose) {
    if (isKeyboardLikelyOpen(metrics)) {
      const full = positive(metrics.fullHeight) || stable || current;
      return { height: Math.max(full, current), waitingForKeyboardClose: true };
    }
    return { height: current, waitingForKeyboardClose: false };
  }

  return { height: current, waitingForKeyboardClose: false };
}
