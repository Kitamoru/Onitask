/**
 * План авторизации: что делать на старте документа.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Решение «ждать SDK / использовать сохранённый
 * initData / взять кэш авторизации / упасть» — это ровно то место, где ломалась
 * загрузка доски. ФАКТ (20.12.2026, логи Production): в документе, открытом
 * по истории (navType=back_forward), POST /api/init не уходил, и загрузка доски
 * не начиналась (boardLoads=0) — приложение оставалось на загрузчике. Причина:
 * Telegram SDK в этом документе не давал initData (фрагмент #tgWebAppData
 * потерян), а восстановление В4 срабатывало ТОЛЬКО если SDK уже появился; если
 * SDK не появлялся, requestInit возвращал sdk_unavailable после 5 с ожидания,
 * даже если сохранённый initData и кэш авторизации были на месте.
 *
 * ЗДЕСЬ РЕШЕНИЕ ЧИСТОЕ: его можно выполнить в тестах (AGENTS.md §5), а не
 * «поискать текстом в исходнике».
 */

import { SDK_WAIT_MS } from './telegramSdk';

/**
 * Сколько ждать появления Telegram SDK, если initData уже сохранён.
 *
 * С сохранённым initData ждать полные 5 с незачем: SDK может дать более
 * свежее значение, но и без него приложение авторизуется. Без сохранённого
 * значения ждём как раньше — тогда SDK нужен обязательно.
 */
export const SDK_WAIT_MS_WITH_STORED_INIT = 800;

/** Что делать на старте документа. */
export type AuthPlan =
  /** Кэш авторизации: сеть не нужна. */
  | { action: 'use-cache'; reason: 'cached-auth' }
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
  /** Есть ли кэш авторизации (InitResponse) в sessionStorage. */
  hasCachedAuth: boolean;
  /** start_param из deep link (если есть — кэш авторизации не используем). */
  startParam: string | null;
  /** Разрешено ли использовать кэш авторизации (false при force-обновлении). */
  allowCache: boolean;
}

/**
 * Сколько ждать SDK при таком входе.
 */
export function authWaitMs(hasStoredInitData: boolean): number {
  return hasStoredInitData ? SDK_WAIT_MS_WITH_STORED_INIT : SDK_WAIT_MS;
}

/**
 * План авторизации по входным данным.
 *
 * Порядок:
 *  1) кэш авторизации (обычный запуск без deep link) — сеть не нужна;
 *  2) initData от SDK;
 *  3) сохранённый initData (волна В4) — в том числе когда SDK не появился;
 *  4) иначе — отказ.
 *
 * Осознанное упрощение: если SDK не появился, start_param мы не знаем, и
 * кэш авторизации может быть использован даже для deep link. Лучше доска с
 * обычной авторизацией, чем её отсутствие.
 */
export function planAuthRequest(input: AuthPlanInput): AuthPlan {
  const stored = typeof input.storedInitData === 'string' ? input.storedInitData : '';
  const fromSdk = typeof input.sdkInitData === 'string' ? input.sdkInitData : '';
  const waitMs = authWaitMs(!!stored);

  // 1) Кэш авторизации: обычный запуск без deep link.
  if (input.allowCache && !input.startParam && input.hasCachedAuth) {
    return { action: 'use-cache', reason: 'cached-auth' };
  }

  // 2) initData от SDK.
  if (fromSdk) {
    return { action: 'call-init', initData: fromSdk, source: 'sdk', waitMs };
  }

  // 3) Сохранённый initData — в том числе когда SDK не появился (В5).
  if (stored) {
    return { action: 'call-init', initData: stored, source: 'stored', waitMs };
  }

  // 4) Ничего нет — авторизация невозможна.
  return { action: 'fail', reason: input.sdkPresent ? 'not_in_twa' : 'sdk_unavailable' };
}
