/**
 * searchQuery — естественно-языковой разбор поискового запроса задач.
 *
 * Примеры:
 *   «kitamoru»                    → задачи, где kitamoru участвует в любой роли
 *   «мои просроченные задачи»     → involved_worker_ids = мои воркеры + overdue
 *   «просроченные задачи Пети»    → overdue + involved_worker_ids Пети (по имени)
 *   «в работе отчёт #срочно»      → column=in_progress + text «отчёт» + tag «срочно»
 *
 * Парсер не трогает текст, если интентов не найдено: обычный поиск по словам
 * и смыслу работает как раньше.
 */
import type { TaskDeadlineState, TaskFilters } from './taskFilters';

export interface SearchWorkerDirectoryEntry {
  id: string;
  displayName: string;
  /** workers.source_id — профиль человека (для «мои» / «меня»). */
  sourceId?: string | null;
}

export interface SearchQueryContext {
  workers: SearchWorkerDirectoryEntry[];
  currentProfileId?: string | null;
  /** Дополнительные алиасы текущего профиля (profiles.display_name). */
  currentAliases?: string[];
}

export interface ParsedSearchQuery {
  textQuery: string;
  filters: TaskFilters;
  intents: string[];
}

const EDGE_PUNCT = /^[.,;:!?()\[\]{}'"\\]+|[.,;:!?()\[\]{}'"\\]+$/g;

const RU_SUFFIXES = [
  'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ой', 'ей', 'ом', 'ем',
  'ах', 'ях', 'ов', 'ев', 'ый', 'ий', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'у', 'ю', 'а', 'я', 'о', 'е', 'ы', 'и', 'ь',
];

function normalizeWord(raw: string): string {
  return raw.toLowerCase().replace(/ё/g, 'е');
}

function stemWord(word: string): string {
  let w = normalizeWord(word);
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    for (const suffix of RU_SUFFIXES) {
      if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
        w = w.slice(0, -suffix.length);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return w;
}

function wordsMatch(aliasWord: string, tokenNorm: string): boolean {
  const a = normalizeWord(aliasWord);
  if (a === tokenNorm) return true;
  const as = stemWord(a);
  const ts = stemWord(tokenNorm);
  return as.length >= 3 && ts.length >= 3 && as === ts;
}

const MY_WORDS = new Set(['мои', 'моя', 'мое', 'моих', 'меня', 'мне', 'я', 'my', 'mine', 'me']);

const FILLER_WORDS = new Set([
  'задачи', 'задача', 'задач', 'задачу', 'задачей', 'задачам', 'задачки', 'задачка',
  'задания', 'задание', 'заданий', 'покажи', 'найди', 'найти', 'все', 'всех',
  'список', 'мне', 'пожалуйста', 'tasks', 'task', 'list', 'show', 'find', 'all',
]);

const STATUS_PHRASES: Array<{ words: string[]; column: string }> = [
  { words: ['в', 'бэклоге'], column: 'backlog' },
  { words: ['в', 'беклоге'], column: 'backlog' },
  { words: ['бэклог'], column: 'backlog' },
  { words: ['беклог'], column: 'backlog' },
  { words: ['backlog'], column: 'backlog' },
  { words: ['в', 'работе'], column: 'in_progress' },
  { words: ['in', 'progress'], column: 'in_progress' },
  { words: ['in_progress'], column: 'in_progress' },
  { words: ['на', 'проверке'], column: 'review' },
  { words: ['ревью'], column: 'review' },
  { words: ['review'], column: 'review' },
  { words: ['готово'], column: 'done' },
  { words: ['выполненные'], column: 'done' },
  { words: ['выполнено'], column: 'done' },
  { words: ['сделанные'], column: 'done' },
  { words: ['done'], column: 'done' },
];

const DEADLINE_PHRASES: Array<{ words: string[]; state: TaskDeadlineState }> = [
  { words: ['без', 'срока'], state: 'none' },
  { words: ['без', 'дедлайна'], state: 'none' },
  { words: ['no', 'deadline'], state: 'none' },
  { words: ['на', 'неделю'], state: 'week' },
  { words: ['неделю'], state: 'week' },
  { words: ['week'], state: 'week' },
  { words: ['сегодня'], state: 'today' },
  { words: ['today'], state: 'today' },
  { words: ['просроченные'], state: 'overdue' },
  { words: ['просроченных'], state: 'overdue' },
  { words: ['просроченная'], state: 'overdue' },
  { words: ['просрочено'], state: 'overdue' },
  { words: ['просрочка'], state: 'overdue' },
  { words: ['overdue'], state: 'overdue' },
];

const PRIORITY_PHRASES: Array<{ words: string[]; priority: string }> = [
  { words: ['высокий', 'приоритет'], priority: 'high' },
  { words: ['приоритет', 'высокий'], priority: 'high' },
  { words: ['high', 'priority'], priority: 'high' },
  { words: ['критический', 'приоритет'], priority: 'critical' },
  { words: ['критический'], priority: 'critical' },
  { words: ['critical', 'priority'], priority: 'critical' },
  { words: ['средний', 'приоритет'], priority: 'medium' },
  { words: ['medium', 'priority'], priority: 'medium' },
  { words: ['низкий', 'приоритет'], priority: 'low' },
  { words: ['low', 'priority'], priority: 'low' },
];

const UNASSIGNED_PHRASES: string[][] = [
  ['без', 'исполнителя'],
  ['без', 'ответственного'],
  ['не', 'назначенные'],
  ['не', 'назначено'],
  ['unassigned'],
];

interface AliasEntry {
  words: string[];
  workerIds: string[];
}

function buildAliases(
  context: SearchQueryContext,
  selfIds: string[],
): AliasEntry[] {
  const map = new Map<string, { words: string[]; ids: Set<string> }>();

  const addAliasWords = (wordsRaw: string[], workerIds: string[]) => {
    const words = wordsRaw
      .map((w) => normalizeWord(w.replace(EDGE_PUNCT, '')))
      .filter((w) => w.length > 0);
    if (words.length === 0) return;
    // Полное имя (может быть из нескольких слов)
    const fullKey = words.join(' ');
    if (words.length > 1 && words.join('').length >= 3) {
      const entry = map.get(fullKey) ?? { words, ids: new Set<string>() };
      workerIds.forEach((id) => entry.ids.add(id));
      map.set(fullKey, entry);
    }
    // Отдельные слова имени (длина >= 3) — «Петя» из «Петя Иванов»
    for (const word of words) {
      if (word.length < 3) continue;
      const entry = map.get(word) ?? { words: [word], ids: new Set<string>() };
      workerIds.forEach((id) => entry.ids.add(id));
      map.set(word, entry);
    }
  };

  for (const worker of context.workers) {
    if (!worker.id || !worker.displayName || !worker.displayName.trim()) continue;
    addAliasWords(worker.displayName.trim().split(/\s+/), [worker.id]);
  }
  if (selfIds.length > 0) {
    for (const alias of context.currentAliases ?? []) {
      if (alias && alias.trim()) addAliasWords(alias.trim().split(/\s+/), selfIds);
    }
  }

  return Array.from(map.values())
    .map((entry) => ({ words: entry.words, workerIds: Array.from(entry.ids) }))
    .sort((a, b) => b.words.length - a.words.length);
}

export function parseSearchQuery(query: string, context: SearchQueryContext = { workers: [] }): ParsedSearchQuery {
  const normalizedInput = query.replace(/\s+/g, ' ').trim();
  if (!normalizedInput) {
    return { textQuery: '', filters: {}, intents: [] };
  }

  interface Tok {
    raw: string;
    norm: string;
    consumed: boolean;
  }
  const tokens: Tok[] = normalizedInput.split(' ').map((raw) => {
    const cleaned = raw.replace(EDGE_PUNCT, '');
    const value = cleaned || raw;
    return { raw: value, norm: normalizeWord(value).replace(/^@+/, ''), consumed: false };
  });

  const filters: TaskFilters = {};
  const intents: string[] = [];
  const columns: string[] = [];
  const priorities: string[] = [];
  const tags: string[] = [];
  const involved: string[] = [];

  const addInvolved = (ids: string[]) => {
    for (const id of ids) if (id && !involved.includes(id)) involved.push(id);
  };

  const consumePhrase = (words: string[]): boolean => {
    const target = words.map((w) => normalizeWord(w));
    for (let i = 0; i + target.length <= tokens.length; i += 1) {
      let ok = true;
      for (let j = 0; j < target.length; j += 1) {
        if (tokens[i + j].consumed || tokens[i + j].norm !== target[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let j = 0; j < target.length; j += 1) tokens[i + j].consumed = true;
        return true;
      }
    }
    return false;
  };

  // ── #теги ────────────────────────────────────────────────────────────────
  for (const token of tokens) {
    if (token.consumed) continue;
    if (token.raw.startsWith('#') && token.raw.length > 1) {
      const tag = token.raw.slice(1).trim();
      if (tag) {
        tags.push(tag);
        intents.push(`tag:${tag}`);
        token.consumed = true;
      }
    }
  }

  // ── Фразовые интенты (статус / дедлайн / приоритет / без исполнителя) ────
  for (const phrase of STATUS_PHRASES) {
    if (consumePhrase(phrase.words)) {
      if (!columns.includes(phrase.column)) columns.push(phrase.column);
      intents.push(`status:${phrase.column}`);
    }
  }
  for (const phrase of DEADLINE_PHRASES) {
    if (consumePhrase(phrase.words)) {
      if (!filters.deadline_state) filters.deadline_state = phrase.state;
      intents.push(`deadline:${phrase.state}`);
    }
  }
  for (const token of tokens) {
    if (token.consumed) continue;
    if (token.norm.startsWith('просроч')) {
      token.consumed = true;
      if (!filters.deadline_state) filters.deadline_state = 'overdue';
      intents.push('deadline:overdue');
    }
  }
  for (const phrase of PRIORITY_PHRASES) {
    if (consumePhrase(phrase.words)) {
      if (!priorities.includes(phrase.priority)) priorities.push(phrase.priority);
      intents.push(`priority:${phrase.priority}`);
    }
  }
  for (const words of UNASSIGNED_PHRASES) {
    if (consumePhrase(words)) {
      filters.unassigned = true;
      intents.push('unassigned');
    }
  }

  // ── Люди: имена коллег и «мои/меня» ──────────────────────────────────────
  const selfIds = context.workers
    .filter((w) => w.id && context.currentProfileId && w.sourceId === context.currentProfileId)
    .map((w) => w.id);
  const aliases = buildAliases(context, selfIds);

  for (const alias of aliases) {
    const target = alias.words;
    for (let i = 0; i + target.length <= tokens.length; i += 1) {
      let ok = true;
      for (let j = 0; j < target.length; j += 1) {
        const token = tokens[i + j];
        if (token.consumed || !wordsMatch(target[j], token.norm)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let j = 0; j < target.length; j += 1) tokens[i + j].consumed = true;
        addInvolved(alias.workerIds);
        intents.push(`person:${alias.workerIds.join(',')}`);
      }
    }
  }

  if (selfIds.length > 0) {
    let myMatched = false;
    for (const token of tokens) {
      if (!token.consumed && MY_WORDS.has(token.norm)) {
        token.consumed = true;
        myMatched = true;
      }
    }
    if (myMatched) {
      addInvolved(selfIds);
      intents.push('person:me');
    }
  }

  if (columns.length > 0) filters.columns = columns;
  if (priorities.length > 0) filters.priorities = priorities;
  if (tags.length > 0) filters.tags = tags;
  if (involved.length > 0) filters.involved_worker_ids = involved;

  if (intents.length === 0) {
    return { textQuery: normalizedInput, filters: {}, intents: [] };
  }

  const remaining = tokens
    .filter((t) => !t.consumed && !FILLER_WORDS.has(t.norm))
    .map((t) => t.raw)
    .join(' ')
    .trim();

  return { textQuery: remaining, filters, intents };
}
