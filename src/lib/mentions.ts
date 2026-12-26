/**
 * mentions — чистые помощники для @упоминаний в композере комментариев.
 *
 * UI: при вводе '@' показывается список воркеров; выбор подставляет
 * '@Display Name ' и запоминает worker.id. На отправку уходят только id тех,
 * чьё '@Display Name' всё ещё присутствует в тексте. В ленте упомянутые
 * отрезки подсвечиваются через splitMentionSegments.
 */

export interface MentionWorker {
  id: string;
  displayName: string;
}

export interface ActiveMentionQuery {
  /** Индекс '@' в тексте */
  start: number;
  /** Позиция курсора — конец заменяемого фрагмента */
  end: number;
  /** Текст после '@' до курсора */
  query: string;
}

/** Находит активный '@запрос' перед курсором. E-mail и закрытые пробелом токены не считаются. */
export function getMentionQuery(text: string, caret: number): ActiveMentionQuery | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, pos);
  const at = before.lastIndexOf('@');
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query)) return null;
  if (query.length > 64) return null;
  return { start: at, end: pos, query };
}

/** Заменяет '@запрос' на '@Display Name ' и возвращает новый курсор. */
export function applyMention(
  text: string,
  mention: ActiveMentionQuery,
  displayName: string,
): { text: string; caret: number; token: string } {
  const token = `@${displayName}`;
  const before = text.slice(0, mention.start);
  const after = text.slice(mention.end);
  const needsSpace = after.length === 0 || !after.startsWith(' ');
  const inserted = `${token}${needsSpace ? ' ' : ''}`;
  const next = `${before}${inserted}${after}`;
  // Курсор — после '@Имя' и одного пробела (вставленного или уже бывшего в тексте).
  return { text: next, caret: before.length + token.length + 1, token };
}

/** Кандидаты для выпадающего списка: без себя, фильтр по подстроке имени. */
export function filterMentionCandidates(
  workers: MentionWorker[],
  query: string,
  excludeId?: string | null,
): MentionWorker[] {
  const q = query.trim().toLowerCase();
  return workers
    .filter((w) => w.id !== excludeId && w.displayName.trim().length > 0)
    .filter((w) => !q || w.displayName.toLowerCase().includes(q))
    .slice(0, 8);
}

/** Оставляет id выбранных упоминаний, чьё '@Display Name' ещё есть в тексте. */
export function activeMentionIds(text: string, selected: MentionWorker[]): string[] {
  const ids: string[] = [];
  for (const worker of selected) {
    if (text.includes(`@${worker.displayName}`) && !ids.includes(worker.id)) {
      ids.push(worker.id);
    }
  }
  return ids;
}

export interface MentionSegment {
  text: string;
  isMention: boolean;
}

/** Режет тело комментария на обычные и упомянутые отрезки (для подсветки). */
export function splitMentionSegments(body: string, names: string[]): MentionSegment[] {
  const unique = Array.from(new Set(names.filter((n) => n.trim().length > 0))).sort(
    (a, b) => b.length - a.length,
  );
  if (unique.length === 0) return [{ text: body, isMention: false }];

  const escapedNames = unique.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(@(?:${escapedNames.join('|')}))`, 'g');
  const parts = body.split(re);
  return parts
    .map((part, idx) => ({ text: part, isMention: idx % 2 === 1 }))
    .filter((segment) => segment.text.length > 0);
}
