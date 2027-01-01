// src/lib/server/reporting/validation.ts
// Общая валидация аргументов аналитики/отчётов: фильтры (query_board_analytics,
// create_report, definition, расписания). Строгая: неизвестные ключи запрещены.

import type { AnalyticsFilters } from './loadBoardAnalytics';

export type AnalyticsFiltersParseResult =
  | { ok: true; filters?: AnalyticsFilters }
  | { ok: false; error: string };

export function parseAnalyticsFilters(raw: unknown): AnalyticsFiltersParseResult {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'filters must be an object.' };
  }
  const record = raw as Record<string, unknown>;
  const allowed = [
    'assignee_ids',
    'reviewer_ids',
    'tags',
    'priorities',
    'sprint_id',
    'include_inbox',
    'include_subtasks',
  ];
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return { ok: false, error: 'filters.' + key + ' is not supported.' };
    }
  }
  const filters: AnalyticsFilters = {};
  for (const key of ['assignee_ids', 'reviewer_ids'] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.length > 50 ||
      value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 100)
    ) {
      return { ok: false, error: 'filters.' + key + ' must be an array of up to 50 ids.' };
    }
    filters[key] = (value as string[]).map((item) => item.trim());
  }
  if (record.tags !== undefined) {
    const value = record.tags;
    if (
      !Array.isArray(value) ||
      value.length > 20 ||
      value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 80)
    ) {
      return { ok: false, error: 'filters.tags must be an array of up to 20 tags.' };
    }
    filters.tags = (value as string[]).map((item) => item.trim());
  }
  if (record.priorities !== undefined) {
    const value = record.priorities;
    if (
      !Array.isArray(value) ||
      value.length > 4 ||
      value.some(
        (item) =>
          typeof item !== 'string' ||
          !['low', 'medium', 'high', 'critical'].includes(item),
      )
    ) {
      return {
        ok: false,
        error: 'filters.priorities must be an array of low|medium|high|critical.',
      };
    }
    filters.priorities = value as string[];
  }
  if (record.sprint_id !== undefined) {
    const value = record.sprint_id;
    if (typeof value !== 'string' || !value.trim() || value.length > 100) {
      return { ok: false, error: 'filters.sprint_id must be a non-empty string.' };
    }
    filters.sprint_id = value.trim();
  }
  for (const key of ['include_inbox', 'include_subtasks'] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      return { ok: false, error: 'filters.' + key + ' must be a boolean.' };
    }
    filters[key] = value;
  }
  return { ok: true, filters };
}
