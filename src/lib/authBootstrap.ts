/**
 * План авторизации: что делать на старте документа.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Решение «какой initData взять / когда упасть» —
 * чистая функция, которую можно выполнить в тестах (AGENTS.md §5).
 *
 * ПРАВИЛА (P0-фикс 25.12.2026):
 *  1) initData от SDK — самый свежий, с ним всегда идём в /api/init;
 *  2) сохранённый initData (sessionStorage, волна В4) — тоже идём в сеть:
 *     сервер принимает его до 24 часов, а живой ответ обновляет роли/доски;
 *  3) кэш авторизации НЕ выбирается раньше сети. Раньше cache-first
 *     использовал старый InitResponse (и зашитый launch_context) все
 *     последующие запуски. Теперь кэш — только запасной путь при временном
 *     сбое сети (canFallbackToCachedAuth) и никогда без initData;
 *  4) нет ни SDK-initData, ни сохранённого — отказ (not_in_twa/sdk_unavailable).
 */

import { SDK_WAIT_MS } from './telegramSdk';

/**
 * Сколько ждать появления Telegram SDK, если initData уже сохранён.
 *
 * С сохранённым initData ждать полные 5 с незачем: SDK может дать более
 * свежее значение, но и без него приложение авторизуется.
 */
export const SDK_WAIT_MS_WITH_STORED_INIT = 800;

/** Что делать на старте документа. */
export type AuthPlan =
  /** Идём в /api/init с initData. */
  | { action: 'call-init'; initData: string; source: 'sdk' | 'stored'; waitMs: number }
  /** Авторизация невозможна. */
  | { action: 'fail'; reason: 'sdk_unavailable' | 'not_in_twa' };

export interface AuthPlanInput {
  /** Telegram SDK в документе появился. */
  sdkPresent: boolean;
  /** initData от SDK (может быть пустым). */
  sdkInitData: string | null;
  /** initData, сохранённый в sessionStorage (волна В4). */
  storedInitData: string | null;
}

/** Сколько ждать SDK при таком входе. */
export function authWaitMs(hasStoredInitData: boolean): number {
  return hasStoredInitData ? SDK_WAIT_MS_WITH_STORED_INIT : SDK_WAIT_MS;
}

/**
 * План авторизации по входным данным.
 *
 * Кэш авторизации в план не входит намеренно: он не содержит initData и не
 * гарантирует свежесть. Сеть — основной путь, кэш — только fallback.
 */
export function planAuthRequest(input: AuthPlanInput): AuthPlan {
  const stored = typeof input.storedInitData === 'string' ? input.storedInitData : '';
  const fromSdk = typeof input.sdkInitData === 'string' ? input.sdkInitData : '';
  const waitMs = authWaitMs(!!stored);

  // 1) initData от SDK — он самый свежий.
  if (fromSdk) {
    return { action: 'call-init', initData: fromSdk, source: 'sdk', waitMs };
  }

  // 2) Сохранённый initData — в том числе когда SDK не появился (В5).
  if (stored) {
    return { action: 'call-init', initData: stored, source: 'stored', waitMs };
  }

  // 3) Ничего нет — авторизация невозможна.
  return { action: 'fail', reason: input.sdkPresent ? 'not_in_twa' : 'sdk_unavailable' };
}

/**
 * Разрешён ли откат на кэш авторизации при временном сбое сети.
 *
 * Только для обычного запуска без deep link (start_param): deep link обязан
 * дойти до сервера, иначе потеряется приглашение/переход. Только если кэш
 * разрешён (не force-refresh) и реально есть.
 */
export function canFallbackToCachedAuth(args: {
  allowCache: boolean;
  hasCachedAuth: boolean;
  startParam: string | null;
}): boolean {
  return args.allowCache && args.hasCachedAuth && !args.startParam;
}
