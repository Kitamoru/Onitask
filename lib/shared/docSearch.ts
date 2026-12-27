// lib/shared/docSearch.ts
// Общие помощники поиска по документам: нормализация лимита, сниппет и
// человекочитаемый канал выдачи для API и MCP.

export const DOC_SEARCH_DEFAULT_LIMIT = 8;
export const DOC_SEARCH_MAX_LIMIT = 20;

export function clampDocSearchLimit(raw: unknown, fallback = DOC_SEARCH_DEFAULT_LIMIT): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(DOC_SEARCH_MAX_LIMIT, value));
}

export function makeDocSearchSnippet(content: string, query: string, maxLength = 400): string {
  const clean = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;

  const firstTerm = query.trim().split(/\s+/).find((part) => part.length >= 2) ?? '';
  const index = firstTerm ? clean.toLowerCase().indexOf(firstTerm.toLowerCase()) : -1;
  if (index < 0) return `${clean.slice(0, maxLength - 1)}…`;

  const start = Math.max(0, index - Math.floor(maxLength / 3));
  const end = Math.min(clean.length, start + maxLength);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

export type DocSearchSource = 'fts' | 'trgm' | 'hybrid';

export function mapDocSearchSource(channels: unknown): DocSearchSource {
  const list = Array.isArray(channels) ? channels.map((channel) => String(channel)) : [];
  const lexical = list.filter((channel) => channel === 'fts' || channel === 'trgm');
  if (lexical.length > 1) return 'hybrid';
  if (lexical.includes('trgm')) return 'trgm';
  return 'fts';
}
