// lib/shared/requestLimits.ts
// Лимит размера тела запроса (общий для MCP и REST-транспортов).
//
// Тело агентского запроса может нести вложения (base64 до ~3 МБ суммарно
// по правилам lib/shared/attachments.ts), поэтому лимит выбран с запасом
// относительно этих ограничений: запрос с вложениями проходит, а заведомо
// бессмысленный мегабайтный мусор отсекается до разбора JSON.

import { DomainError } from './errors';

/** 4 МБ — потолок тела запроса (вложения укладываются с запасом). */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

export const MAX_REQUEST_BODY_BYTES_ENV = 'MCP_MAX_BODY_BYTES';

/**
 * Потолок тела запроса в байтах. Переопределяется переменной окружения
 * MCP_MAX_BODY_BYTES (байты); неверное значение игнорируется.
 */
export function maxRequestBodyBytes(): number {
  const raw = process.env[MAX_REQUEST_BODY_BYTES_ENV];
  const parsed = raw ? Number(raw) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  return DEFAULT_MAX_REQUEST_BODY_BYTES;
}

export function payloadTooLarge(maxBytes: number): DomainError {
  return new DomainError(
    413,
    'payload_too_large',
    `Request body is too large (limit ${maxBytes} bytes).`
  );
}

/**
 * Размер тела, объявленный клиентом (Content-Length). null — заголовка нет
 * (чанкованная передача) либо значение нечисловое.
 */
export function declaredBodySize(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/** Размер строки в байтах UTF-8 (для проверки тела без Content-Length). */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
