/**
 * commentMentions — серверная валидация @упоминаний в комментариях (AGENT-08 / 188).
 *
 * Клиент присылает массив workers.id. Роут проверяет синтаксис здесь, затем
 * сверяет id с активными human-воркерами воркспейса задачи.
 */

export const MAX_COMMENT_MENTIONS = 20;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ParsedMentionIds =
  | { ok: true; ids: string[] }
  | { ok: false; error: string };

export function parseMentionIds(raw: unknown): ParsedMentionIds {
  if (raw === undefined || raw === null) {
    return { ok: true, ids: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'Поле "mentions" должно быть массивом ID' };
  }

  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
      return { ok: false, error: 'Некорректный ID упоминания' };
    }
    const id = value.trim().toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }

  if (ids.length > MAX_COMMENT_MENTIONS) {
    return {
      ok: false,
      error: `Не более ${MAX_COMMENT_MENTIONS} упоминаний в одном комментарии`,
    };
  }

  return { ok: true, ids };
}

/** Убирает автора из списка упоминаний (самому себе уведомление не нужно). */
export function withoutAuthor(ids: string[], authorWorkerId: string | null | undefined): string[] {
  if (!authorWorkerId) return ids;
  const author = authorWorkerId.toLowerCase();
  return ids.filter((id) => id.toLowerCase() !== author);
}
