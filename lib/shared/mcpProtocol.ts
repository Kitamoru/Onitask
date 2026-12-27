// lib/shared/mcpProtocol.ts
// Согласование версии протокола MCP (Streamable HTTP).
//
// Спецификация MCP:
// - на `initialize` клиент объявляет версию в `params.protocolVersion`;
//   сервер отвечает поддерживаемой версией: если запрошенная поддерживается —
//   той же самой, иначе — другой поддерживаемой (клиент сам решает, продолжать ли);
// - на каждом последующем HTTP-запросе клиент объявляет выбранную версию
//   заголовком `MCP-Protocol-Version`. Если сервер её не поддерживает —
//   HTTP 400 с перечнем поддерживаемых версий, чтобы клиент переключился сам;
// - отсутствие заголовка трактуется как версия по умолчанию: старые клиенты,
//   которые заголовок не шлют, продолжают работать.

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/**
 * Поддерживаемые ревизии спецификации.
 *
 * - 2025-03-26 — базовая Streamable HTTP (текстовый результат tools/call).
 * - 2025-06-18 — та же ревизия + структурированный вывод инструментов
 *   (outputSchema/structuredContent) и запрет JSON-RPC-батчинга (батчинг
 *   сервер и не поддерживал).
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

/** Самая новая поддерживаемая ревизия — её предлагаем при несовпадении. */
export const LATEST_SUPPORTED_PROTOCOL_VERSION: SupportedProtocolVersion =
  '2025-06-18';

export interface ProtocolNegotiation {
  /** Версия, которую сервер объявляет в initialize и в заголовке ответа. */
  version: SupportedProtocolVersion;
  /** Запрошенная клиентом версия (null — версии не было). */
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

/**
 * Согласование версии на `initialize`.
 *
 * Заголовок уже провалидирован вызывающим кодом (неподдерживаемый заголовок
 * отклоняется с 400 до разбора тела). В `initialize` приоритет у
 * `params.protocolVersion`:
 * - поддерживаемая версия — возвращаем её как есть;
 * - неподдерживаемая — отвечаем самой новой поддерживаемой (HTTP 200): по
 *   спецификации клиент сам решает, продолжать ли работу;
 * - поле отсутствует/пустое/не строка — действует согласование по заголовку.
 */
export function negotiateInitializeProtocol(
  header: ProtocolNegotiation,
  rawParamsVersion: unknown
): ProtocolNegotiation {
  if (typeof rawParamsVersion !== 'string' || !rawParamsVersion.trim()) {
    return header;
  }
  const requested = rawParamsVersion.trim();
  const match = SUPPORTED_PROTOCOL_VERSIONS.find((version) => version === requested);
  if (match) {
    return { version: match, requested, supported: true };
  }
  return {
    version: LATEST_SUPPORTED_PROTOCOL_VERSION,
    requested,
    supported: false,
  };
}

/**
 * Формат успешного результата tools/call без дублирования payload.
 *
 * - `2025-03-26` (и инструменты без outputSchema): только text JSON —
 *   старые клиенты читают content[0].text, structuredContent в этой ревизии нет.
 * - `2025-06-18` и новее с объявленной outputSchema: только structuredContent;
 *   content остаётся обязательным массивом (пустой массив валиден по схеме).
 * Ошибки инструмента (isError) форматирует route отдельно.
 */
export interface McpToolCallPayload {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: unknown;
}

export function formatToolCallResult(
  result: unknown,
  protocolVersion: SupportedProtocolVersion,
  hasOutputSchema: boolean
): McpToolCallPayload {
  if (protocolVersion !== '2025-03-26' && hasOutputSchema) {
    return { content: [], structuredContent: result };
  }
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}
