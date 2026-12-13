// lib/shared/agentKeyCache.ts
// Кэш проверки MCP-ключа (контракт §2.3).
//
// Зачем. resolveAgentKey на каждый вызов делал три обращения к БД: SELECT ключа,
// SELECT владельца-человека и UPDATE last_used_at. Агент в цикле опроса делает
// десятки вызовов в минуту — и вся эта работа уходила на повторную проверку
// одного и того же ключа.
//
// Что кэшируется. Разрешённый контекст ключа (доска, allowed_tools, лимиты,
// личность агента, потолок прав владельца) вместе со сроком действия ключа.
//
// Два окна, оба намеренные:
//
//   · ОКНО ОТЗЫВА (до TTL). Отзыв ключа (revoked_at), смена allowed_tools и
//     смена роли владельца замечаются не сразу, а в пределах TTL кэша. Это
//     ЦЕНА кэша: 45 секунд, в течение которых отозванный ключ ещё работает.
//     Раньше отзыв действовал мгновенно — если для вас это неприемлемо,
//     уменьшите TTL.
//
//   · СРОК ДЕЙСТВИЯ ключа (expires_at). Проверяется ВСЕГДА, даже на попадании
//     в кэш: истёкший ключ не работает мгновенно. Кэш не продлевает жизнь
//     ключа — он только откладывает проверку отзыва.
//
// last_used_at обновляется при промахе кэша, то есть не чаще раза в TTL на
// ключ: телеметрия остаётся, но перестаёт быть причиной записи на каждый вызов.

import type { AgentKeyContext } from './mcpAuth';

/** TTL кэша: 45 секунд (окно отзыва ≈ минута). */
export const KEY_CACHE_TTL_MS = 45_000;

export interface AgentKeyCacheEntry {
  context: AgentKeyContext;
  /** Момент истечения ключа (мс). null — бессрочный ключ. */
  keyExpiresAt: number | null;
  cachedAt: number;
}

const cache = new Map<string, AgentKeyCacheEntry>();

/**
 * Кэш живёт в памяти процесса. На serverless это кэш одного инстанса:
 * у разных инстансов окно отзыва своё, но не длиннее TTL.
 */
export function getCachedAgentKey(
  keyHash: string
): AgentKeyCacheEntry | null {
  const entry = cache.get(keyHash);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt >= KEY_CACHE_TTL_MS) {
    cache.delete(keyHash);
    return null;
  }
  return entry;
}

export function setCachedAgentKey(
  keyHash: string,
  entry: Omit<AgentKeyCacheEntry, 'cachedAt'>
): void {
  cache.set(keyHash, { ...entry, cachedAt: Date.now() });
}

/**
 * Сброс кэша. Нужен тестам (изоляция сценариев) и процедуре отзыва ключа,
 * если она выполняется в том же процессе.
 */
export function clearAgentKeyCache(): void {
  cache.clear();
}
