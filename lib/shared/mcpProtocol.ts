// lib/shared/mcpProtocol.ts
// Согласование версии протокола MCP (Streamable HTTP).
//
// Спецификация MCP: клиент объявляет версию протокола заголовком
// `MCP-Protocol-Version` на каждом запросе. Если сервер её не поддерживает —
// HTTP 400 с перечнем поддерживаемых версий, чтобы клиент переключился сам.
// Отсутствие заголовка трактуется как версия по умолчанию: старые клиенты,
// которые заголовок не шлют, продолжают работать.

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/**
 * Поддерживаемые ревизии спецификации.
 *
 * - 2025-03-26 — базовая Streamable HTTP (текущий режим сервера).
 * - 2025-06-18 — та же ревизия + структурированный вывод инструментов
 *   (outputSchema/structuredContent — он уже объявлен и работает) и запрет
 *   JSON-RPC-батчинга (батчинг сервер и не поддерживал).
 *
 * Более новые ревизии (2025-11-25, 2026-07-28) сервер пока не заявляет:
 * заявлять поддержку без реализации их требований было бы враньём клиенту,
 * поэтому такие версии честно отклоняются с 400 и списком поддерживаемых.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-03-26',
  '2025-06-18',
] as const;

export type SupportedProtocolVersion =
  (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

export interface ProtocolNegotiation {
  /** Версия, которую сервер объявляет в initialize и в заголовке ответа. */
  version: SupportedProtocolVersion;
  /** Версия из заголовка клиента (null — заголовка не было). */
  requested: string | null;
  /** false — клиент прислал версию, которую сервер не поддерживает. */
  supported: boolean;
}

export function negotiateProtocolVersion(
  raw: string | null | undefined
): ProtocolNegotiation {
  const requested = raw?.trim() ? raw.trim() : null;
  if (!requested) {
    return {
      version: DEFAULT_PROTOCOL_VERSION,
      requested: null,
      supported: true,
    };
  }
  const match = SUPPORTED_PROTOCOL_VERSIONS.find((version) => version === requested);
  if (match) {
    return { version: match, requested, supported: true };
  }
  return {
    version: DEFAULT_PROTOCOL_VERSION,
    requested,
    supported: false,
  };
}
