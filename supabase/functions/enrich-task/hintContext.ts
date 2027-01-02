// supabase/functions/enrich-task/hintContext.ts
// Чистые сборщики evidence-карточек для ai_hint v2 (без Deno API — тестируются в vitest).
import { tokenize } from './hintOutput.ts';

export type Audience = 'human' | 'agent' | 'unknown';

export interface EvidenceCard {
  card_id: string;
  kind: 'related' | 'comment' | 'history' | 'subtasks' | 'doc';
  facts: Record<string, unknown>;
  source?: Record<string, unknown> | null;
  /** related: прошёл топикальный гейт и может быть evidence; false — только контекст. */
  evidence?: boolean;
}

export interface RelatedInput {
  task_id: string;
  full_id: string;
  title: string;
  description?: string | null;
  column: string;
  similarity: number | null;
  origin: 'semantic' | 'lexical';
}

export interface BuildRelatedOptions {
  excludeIds?: Set<string>;
  max?: number;
  includeSnippet?: boolean;
  taskTitle?: string;
  taskDescription?: string | null;
  /** minimal: без snippet и без полей, не входящих в minimal-контракт §3.7. */
  minimal?: boolean;
}

export interface RawComment {
  id: string;
  body: string;
  created_at: string;
  author_type: 'human' | 'agent' | string;
  author_name: string;
  source: string;
}

export interface RawSubtask {
  id: string;
  full_id: string;
  title: string;
  column: string;
  subtask_index?: number | null;
}

export interface RawDoc {
  chunk_id: string;
  document_id: string;
  filename?: string | null;
  title?: string | null;
  section?: string | null;
  content?: string | null;
  score?: number | null;
}

function titleTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9]+/u)
    .filter((t) => t.length >= 3);
}

export function titleOverlap(a: string, b: string): number {
  const sa = new Set(titleTokens(a));
  const sb = new Set(titleTokens(b));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function truncate(text: string, max: number): string {
  const s = text.trim();
  return s.length <= max ? s : s.slice(0, max).trimEnd();
}

const RARE_STOP = new Set([
  'этот', 'эта', 'это', 'эти', 'для', 'как', 'что', 'чтобы', 'при', 'или', 'если',
  'без', 'над', 'под', 'есть', 'быть', 'весь', 'все', 'всех', 'также', 'еще',
  'уже', 'после', 'перед', 'через', 'между', 'только', 'свой', 'свои', 'своих',
  'наш', 'наши', 'про', 'где', 'когда', 'который', 'которая', 'которые', 'которых',
  'нужно', 'нужен', 'надо', 'может', 'может', 'будет', 'были', 'было', 'него', 'нее',
]);

function rareTokens(text: string): string[] {
  return tokenize(text).filter((t) => !RARE_STOP.has(t));
}

/** Доля редких слов snippet, встречающихся в тексте задачи (для топикального гейта). */
export function snippetRareOverlap(taskText: string, snippet: string | null | undefined): number {
  if (!snippet) return 0;
  const sn = new Set(rareTokens(snippet));
  if (sn.size === 0) return 0;
  const task = new Set(rareTokens(taskText));
  let inter = 0;
  for (const t of sn) if (task.has(t)) inter++;
  return inter / sn.size;
}

export function buildRelatedCards(
  semantic: RelatedInput[],
  lexical: RelatedInput[],
  opts: BuildRelatedOptions = {},
): EvidenceCard[] {
  const exclude = opts.excludeIds ?? new Set<string>();
  const max = opts.max ?? 3;
  const includeSnippet = opts.includeSnippet !== false;
  const merged = new Map<string, { sem?: RelatedInput; lex?: RelatedInput }>();
  for (const r of semantic) {
    if (!r.task_id || exclude.has(r.task_id)) continue;
    merged.set(r.task_id, { ...(merged.get(r.task_id) ?? {}), sem: r });
  }
  for (const r of lexical) {
    if (!r.task_id || exclude.has(r.task_id)) continue;
    merged.set(r.task_id, { ...(merged.get(r.task_id) ?? {}), lex: r });
  }
  const cards = Array.from(merged.values()).map(({ sem, lex }) => {
    const base = (lex ?? sem)!;
    const cosine = typeof sem?.similarity === 'number' ? sem.similarity : null;
    const titleSim = typeof lex?.similarity === 'number' ? lex.similarity : null;
    const origin: 'semantic' | 'lexical' = lex ? 'lexical' : 'semantic';
    return { base, cosine, titleSim, origin };
  });
  // title_overlap считается между заголовком кандидата и заголовком задачи
  const taskTitle = opts.taskTitle ?? '';
  const taskText = `${taskTitle} ${opts.taskDescription ?? ''}`.trim();
  const minimal = opts.minimal === true;
  const enriched = cards.map(({ base, cosine, titleSim, origin }) => {
    const overlap = taskTitle ? titleOverlap(taskTitle, base.title) : 0;
    const snOverlap = snippetRareOverlap(taskText, base.description ?? null);
    const dupCandidate = origin === 'lexical' || ((cosine ?? 0) >= 0.9 && overlap >= 0.55);
    // Тематический гейт semantic (§3.11): lexical всегда evidence; semantic — по порогам.
    const passedGate = origin === 'lexical' || (
      (cosine ?? 0) >= 0.82 &&
      (overlap >= 0.45 || snOverlap >= 0.3 || (cosine ?? 0) >= 0.88)
    );
    return { base, cosine, titleSim, origin, overlap, dupCandidate, passedGate };
  });
  enriched.sort((a, b) => {
    if (Number(b.dupCandidate) !== Number(a.dupCandidate)) return Number(b.dupCandidate) - Number(a.dupCandidate);
    const sa = Math.max(a.cosine ?? 0, a.titleSim ?? 0);
    const sb = Math.max(b.cosine ?? 0, b.titleSim ?? 0);
    return sb - sa;
  });
  return enriched.slice(0, max).map(({ base, cosine, titleSim, origin, overlap, dupCandidate, passedGate }) => {
    const facts: Record<string, unknown> = minimal
      ? {
          full_id: base.full_id,
          title: base.title,
          column: base.column,
          similarity: cosine ?? titleSim,
          dup_candidate: dupCandidate,
          is_done: base.column === 'done',
        }
      : {
          full_id: base.full_id,
          title: base.title,
          column: base.column,
          similarity: cosine,
          title_similarity: titleSim,
          title_overlap: Number(overlap.toFixed(3)),
          dup_candidate: dupCandidate,
          origin,
          is_done: base.column === 'done',
          ...(includeSnippet && base.description ? { snippet: truncate(base.description, 100) } : {}),
        };
    return {
      card_id: 'related:' + base.full_id,
      kind: 'related' as const,
      facts,
      evidence: minimal ? (origin === 'lexical' || passedGate) : passedGate,
      source: {
        kind: 'related_task',
        task_id: base.task_id,
        full_id: base.full_id,
        title: base.title,
        similarity: cosine ?? titleSim ?? 0,
        origin,
      },
    };
  });
}

const QUESTION_RE = /\?|\b(вопрос|нужно|надо|не могу|жд[её]т|ответь|блокер|ошибка|подскажи|уточни)\b/iu;

export function isQuestionOrBlocker(text: string): boolean {
  return QUESTION_RE.test(text);
}

export function selectComments(comments: RawComment[], limit = 3): RawComment[] {
  const live = comments.filter((c) => !['result', 'subtask', 'cron'].includes(c.source));
  const system = live.filter((c) => c.source === 'system');
  const normal = live.filter((c) => c.source !== 'system');
  const byDateDesc = (a: RawComment, b: RawComment) => b.created_at.localeCompare(a.created_at);
  normal.sort(byDateDesc);
  system.sort(byDateDesc);
  const picked: RawComment[] = [];
  const add = (c?: RawComment) => {
    if (c && !picked.includes(c) && picked.length < limit) picked.push(c);
  };
  add(normal.find((c) => c.source === 'review'));
  add(normal.find((c) => c.author_type === 'human' && isQuestionOrBlocker(c.body)));
  add(normal.find((c) => c.author_type === 'agent' && isQuestionOrBlocker(c.body)));
  for (const c of normal) add(c);
  if (picked.length < limit) for (const c of system) add(c);
  return picked.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function buildCommentCards(comments: RawComment[], limit = 3): EvidenceCard[] {
  return selectComments(comments, limit).map((c, idx) => ({
    card_id: 'comment:' + (idx + 1),
    kind: 'comment' as const,
    facts: {
      source: c.source,
      author_type: c.author_type,
      author_name: c.author_name,
      at: c.created_at,
      created_at: c.created_at,
      text: truncate(c.body, 200),
    },
    source: {
      kind: 'comment',
      comment_id: c.id,
      created_at: c.created_at,
      author_type: c.author_type,
      source: c.source,
    },
  }));
}

export function buildHistoryCard(returnsFromReview: number, lastFixReason: string | null): EvidenceCard | null {
  const reason = (lastFixReason ?? '').trim();
  if (returnsFromReview <= 0 && !reason) return null;
  return {
    card_id: 'history',
    kind: 'history',
    facts: {
      returns_from_review: returnsFromReview,
      ...(reason ? { last_fix_reason: truncate(reason, 200) } : {}),
    },
  };
}

export function buildSubtasksCard(subtasks: RawSubtask[]): EvidenceCard | null {
  if (subtasks.length === 0) return null;
  return {
    card_id: 'subtasks',
    kind: 'subtasks',
    facts: {
      items: subtasks.slice(0, 5).map((s) => ({ full_id: s.full_id, title: s.title, column: s.column })),
    },
  };
}

export function buildDocCards(docs: RawDoc[]): EvidenceCard[] {
  return docs.map((d) => ({
    card_id: 'doc:' + d.chunk_id,
    kind: 'doc' as const,
    facts: {
      filename: d.filename ?? '',
      section: d.section ?? '',
      content: d.content ?? '',
    },
    source: {
      document_id: d.document_id,
      chunk_id: d.chunk_id,
      filename: d.filename ?? '',
      title: d.title ?? null,
      section: d.section ?? null,
      score: typeof d.score === 'number' ? d.score : 0,
    },
  }));
}

export function buildAudience(workerType: string | null | undefined): Audience {
  if (workerType === 'human') return 'human';
  if (workerType === 'agent') return 'agent';
  return 'unknown';
}

export function buildTopicWords(input: {
  title: string;
  description?: string | null;
  relatedTitles?: string[];
  subtaskTitles?: string[];
  sprintName?: string | null;
}): Set<string> {
  const parts = [input.title, input.description ?? '', ...(input.relatedTitles ?? []), ...(input.subtaskTitles ?? []), input.sprintName ?? ''];
  const set = new Set<string>();
  for (const p of parts) for (const t of tokenize(p)) set.add(t);
  return set;
}

export function stableCardsJson(cards: EvidenceCard[]): string {
  return JSON.stringify(cards);
}
