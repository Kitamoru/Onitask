// lib/shared/listCursor.ts
// Непрозрачный keyset-курсор для постраничных read-only инструментов
// (get_tasks_by_column, find_tasks).
//
// Ключ сортировки всегда заканчивается на (created_at, id): одного created_at
// мало — при равном времени страницы перемешивались бы между запросами.
// blocking_value попадает в курсор только у сортировки Smart Backlog: там он
// часть ключа (DESC), без него вторая страница начиналась бы с начала.

import { invalidParams } from './errors';

export interface ListCursor {
  created_at: string;
  id: string;
  blocking_value?: number | null;
}

export function encodeCursor(cursor: ListCursor): string {
  return btoa(JSON.stringify(cursor));
}

/** Бросает 400 invalid_params на любом мусоре: битый курсор не должен молча
 *  превращаться в «первая страница». */
export function decodeCursor(raw: string): ListCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(raw));
  } catch {
    throw invalidParams('cursor is not a valid pagination cursor.');
  }
  const cursor = parsed as Partial<ListCursor> | null;
  if (
    !cursor ||
    typeof cursor.created_at !== 'string' ||
    typeof cursor.id !== 'string' ||
    Number.isNaN(Date.parse(cursor.created_at))
  ) {
    throw invalidParams('cursor is not a valid pagination cursor.');
  }
  return {
    created_at: cursor.created_at,
    id: cursor.id,
    blocking_value:
      typeof cursor.blocking_value === 'number' ? cursor.blocking_value : null,
  };
}
