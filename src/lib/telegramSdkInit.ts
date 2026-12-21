/**
 * Стартовые вызовы Telegram SDK — РОВНО ОДИН РАЗ на документ.
 *
 * ФАКТ (логи Production 21.12.2026): `useTelegramAuth()` вызывают пять
 * независимых компонентов, и каждый экземпляр выполнял `tg.ready()`,
 * `tg.expand()` и `tg.requestFullscreen()`. Итог на один документ: пять
 * запросов полноэкранного режима, и каждый падает (`fullscreenFailed`),
 * потому что приложение уже в полноэкранном режиме.
 *
 * Здесь вызовы делаются один раз на документ (модуль общий для всех
 * экземпляров хука) и полноэкранный режим не запрашивается повторно, если он
 * уже включён.
 */

export interface TelegramSdkLike {
  ready?: () => void;
  expand?: () => void;
  isFullscreen?: boolean;
  requestFullscreen?: () => void;
}

/**
 * Запрашивать ли полноэкранный режим при старте.
 *
 * 21.12.2026 флаг временно выключали: проверяли, не он ли вызывает вторую
 * загрузку документа. Проверка показала, что двойная загрузка сохраняется и
 * без него, поэтому полноэкранный режим возвращён.
 */
export const SDK_FULLSCREEN_REQUEST_ENABLED = true;

let initialized = false;

/** Выполнились ли стартовые вызовы SDK в этом документе. */
export function telegramSdkInitialized(): boolean {
  return initialized;
}

/**
 * Выполнить стартовые вызовы SDK. Возвращает true, если именно этот вызов
 * выполнил их (первый на документ), и false, если они уже были выполнены
 * или SDK недоступен.
 */
export function initTelegramSdkOnce(tg: TelegramSdkLike | null | undefined): boolean {
  if (!tg || initialized) return false;
  initialized = true;
  try {
    tg.ready?.();
  } catch {
    /* клиент не поддерживает — не критично */
  }
  try {
    tg.expand?.();
  } catch {
    /* клиент не поддерживает — не критично */
  }
  // Полноэкранный режим: просим только если его ещё нет. Повторный запрос
  // на уже включённом режиме падает (fullscreenFailed) и не нужен.
  if (SDK_FULLSCREEN_REQUEST_ENABLED && !tg.isFullscreen && typeof tg.requestFullscreen === 'function') {
    try {
      tg.requestFullscreen();
    } catch {
      /* клиент не поддерживает — expand() уже даёт максимальную высоту */
    }
  }
  return true;
}

/** Сбросить состояние (только для тестов). */
export function resetTelegramSdkInit(): void {
  initialized = false;
}
