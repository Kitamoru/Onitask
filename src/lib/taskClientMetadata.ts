/**
 * P1-1: клиентские поля metadata задачи.
 *
 * Клиент владеет только external_links. Серверные ключи (review_pending,
 * dispatch_blocked, last_fix_reason, checkpoint, result и т.п.) не принимаются
 * от клиента и не затираются при merge.
 */

export const CLIENT_METADATA_KEYS = ['external_links'] as const;

export type ExternalLink = { label: string; url: string };

export type SanitizeClientMetadataResult =
  | { ok: true; hasChanges: boolean; metadata: Record<string, unknown> }
  | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeExternalLinks(value: unknown): ExternalLink[] | null {
  if (!Array.isArray(value)) return null;
  const links: ExternalLink[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!label || !url) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    } catch {
      return null;
    }
    links.push({ label, url });
  }
  return links;
}

/**
 * Валидирует входящий metadata клиента.
 * - не-объект / отсутствие external_links → ok, но изменений нет (legacy-клиент);
 * - external_links не массив или элемент не {label, url} с http/https → ошибка 400.
 */
export function sanitizeClientTaskMetadata(input: unknown): SanitizeClientMetadataResult {
  if (!isPlainObject(input)) {
    return { ok: true, hasChanges: false, metadata: {} };
  }
  if (!('external_links' in input)) {
    return { ok: true, hasChanges: false, metadata: {} };
  }
  const links = sanitizeExternalLinks(input.external_links);
  if (!links) {
    return { ok: false, error: 'Некорректный формат metadata.external_links' };
  }
  return { ok: true, hasChanges: true, metadata: { external_links: links } };
}

/**
 * Сохраняет все существующие ключи metadata и перезаписывает только
 * whitelist-ключи из incoming.
 */
export function mergeClientTaskMetadata(
  existing: unknown,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const base = isPlainObject(existing) ? { ...existing } : {};
  for (const key of CLIENT_METADATA_KEYS) {
    if (key in incoming) base[key] = incoming[key];
  }
  return base;
}
