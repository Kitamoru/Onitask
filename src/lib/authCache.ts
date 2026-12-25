/**
 * Кэш ответа /api/init в sessionStorage.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Раньше кэш лежал в useTelegramAuth без TTL и
 * сохранял ответ целиком — вместе с launch_context. Первый глубокий переход
 * на задачу/календарь оставлял launch_context в кэше, и каждый следующий
 * обычный запуск в этой же WebView-сессии снова применял старый deep link
 * (открывал старую задачу или уводил на /calendar). Плюс кэш жил вечно:
 * роли, список досок и воркер не обновлялись до конца сессии.
 *
 * Теперь запись — { savedAt, data } с TTL, а одноразовые поля (launch_context,
 * launch_error) в кэш не попадают: они относятся только к текущему документу.
 * Кэш — запасной путь на случай сетевого сбоя, а не основной источник auth.
 */

import type { InitResponse } from '../../types/api';

/** Ключ sessionStorage. Совместим с прежним именем. */
export const AUTH_CACHE_KEY = 'onitask_auth';

/** Сколько живёт кэш ответа /api/init. */
export const AUTH_CACHE_TTL_MS = 10 * 60_000;

/** Минимальный интерфейс хранилища — чтобы модуль проверялся без окна. */
export interface AuthCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

interface AuthCacheRecord {
  savedAt: number;
  data: InitResponse;
}

function resolveStorage(): AuthCacheStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Убрать из ответа одноразовые поля текущего запуска.
 *
 * launch_context/launch_error — про этот документ, а не про пользователя:
 * кэшировать их нельзя, иначе старый deep link «прилипает» к следующим
 * открытиям приложения.
 */
export function withoutOneTimeLaunch(data: InitResponse): InitResponse {
  if (!('launch_context' in data) && !('launch_error' in data)) return data;
  const { launch_context: _launchContext, launch_error: _launchError, ...rest } = data;
  return rest as InitResponse;
}

/** Записать ответ авторизации в кэш. */
export function saveAuthCache(
  data: InitResponse,
  options?: { storage?: AuthCacheStorage | null; now?: number },
): boolean {
  const storage = options?.storage === undefined ? resolveStorage() : options.storage;
  if (!storage) return false;
  const now = options?.now ?? Date.now();
  try {
    const record: AuthCacheRecord = { savedAt: now, data: withoutOneTimeLaunch(data) };
    storage.setItem(AUTH_CACHE_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Прочитать кэш, если он жив и имеет ожидаемую форму.
 *
 * Старый формат (сырой InitResponse без savedAt) считается протухшим:
 * вызвать /api/init дешевле, чем тащить кэш неизвестного возраста.
 */
export function loadAuthCache(options?: {
  storage?: AuthCacheStorage | null;
  now?: number;
  ttlMs?: number;
}): InitResponse | null {
  const storage = options?.storage === undefined ? resolveStorage() : options.storage;
  if (!storage) return null;
  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? AUTH_CACHE_TTL_MS;
  let raw: string | null;
  try {
    raw = storage.getItem(AUTH_CACHE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Partial<AuthCacheRecord>;
  if (typeof record.savedAt !== 'number' || !Number.isFinite(record.savedAt)) return null;
  if (now - record.savedAt > ttlMs) return null;
  const data = record.data as Partial<InitResponse> | undefined;
  if (!data || typeof data !== 'object') return null;
  if (!data.worker || typeof data.worker !== 'object') return null;
  if (!Array.isArray(data.workspaces)) return null;
  return data as InitResponse;
}

/** Удалить кэш (например, сервер ответил 401 на initData). */
export function clearAuthCache(options?: { storage?: AuthCacheStorage | null }): void {
  const storage = options?.storage === undefined ? resolveStorage() : options.storage;
  if (!storage) return;
  try {
    storage.removeItem?.(AUTH_CACHE_KEY);
  } catch {
    /* хранилище недоступно */
  }
}
