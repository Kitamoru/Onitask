// supabase/functions/enrich-task/hintOutput.ts
// Чистые функции пост-обработки ai_hint v2 (без Deno API — тестируются в vitest).
// Канонический порядок проверки варианта (см. ТР §3.4/§3.11):
// evidence-карточка → normalizeHint/мягкий лимит → standalone-lint → анти-эхо → grounding.

export const HINT_PROMPT_VERSION = 'hint-v2';
export const SOFT_ACCEPT_CHARS = 160;
export const HARD_CAP_CHARS = 200;
export const MIN_SAFE_CUT_CHARS = 120;

export interface HintOption {
  text: string;
  evidence: string;
}

export interface NormalizedHint {
  hint: string | null;
  truncated: boolean;
}

export interface GroundingContext {
  allowedIds: Set<string>;
  numbers: number[];
}

const SUBJECT_WORDS = new Set([
  'ревьюер', 'ревью', 'агент', 'комментарий', 'комментарии', 'спринт', 'подзадача',
  'подзадачи', 'задача', 'задачи', 'исполнитель', 'автор', 'команда',
]);
const BAD_START_WORDS = new Set(['это', 'там', 'выше', 'ниже', 'также', 'ещё', 'еще', 'и', 'а', 'но']);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TASK_ID_RE = /[A-Z]{2,6}-\d+(?:-SUB-\d+)?/gi;
const NUMBER_RE = /(?<![\w.,-])-?\d+(?:[.,]\d+)?(?![\d.,])/g;

function lower(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е');
}

export function tokenize(text: string): string[] {
  return lower(text).split(/[^a-zа-я0-9]+/u).filter((t) => t.length >= 4);
}

function unique<T>(arr: T[]): T[] {
  return Array.from(new Set(arr));
}

export function normalizeOptions(raw: unknown): HintOption[] {
  if (!Array.isArray(raw)) return [];
  const out: HintOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text : '';
    const evidence = typeof rec.evidence === 'string' ? rec.evidence.trim() : '';
    out.push({ text, evidence });
    if (out.length >= 2) break;
  }
  return out;
}

function stripWrappers(text: string): string {
  let s = text.trim();
  s = s.replace(/^\`\`\`(?:json)?\s*/i, '').replace(/\s*\`\`\`$/i, '');
  s = s.replace(/^[*_`]+|[*_`]+$/g, '').trim();
  const pairs: Array<[string, string]> = [['«', '»'], ['"', '"'], ['„', '“'], ["'", "'"]];
  for (const [a, b] of pairs) {
    if (s.startsWith(a) && s.endsWith(b) && s.length > a.length + b.length) {
      s = s.slice(a.length, s.length - b.length).trim();
    }
  }
  return s;
}

export function normalizeHint(raw: unknown): NormalizedHint {
  if (typeof raw !== 'string') return { hint: null, truncated: false };
  let s = stripWrappers(raw.replace(/\s+/g, ' '));
  if (!s) return { hint: null, truncated: false };
  if (s.length <= HARD_CAP_CHARS) return { hint: s, truncated: false };

  const hard = s.slice(0, HARD_CAP_CHARS);
  let cut = -1;
  for (let i = hard.length - 1; i >= MIN_SAFE_CUT_CHARS; i--) {
    const ch = hard[i];
    const next = hard[i + 1];
    if ((ch === '.' || ch === '!' || ch === '?' || ch === ';') && (next === undefined || /\s/.test(next))) {
      cut = i + 1;
      break;
    }
  }
  if (cut < 0) {
    const em = hard.lastIndexOf(' — ');
    if (em >= MIN_SAFE_CUT_CHARS) cut = em;
  }
  if (cut < 0) {
    const sp = hard.lastIndexOf(' ');
    if (sp >= MIN_SAFE_CUT_CHARS) cut = sp;
  }
  if (cut < 0) return { hint: null, truncated: true };
  const out = hard.slice(0, cut).trim();
  return out ? { hint: out, truncated: true } : { hint: null, truncated: true };
}

export function standaloneFail(hint: string, topicWords: Set<string>): boolean {
  const s = hint.trim();
  if (!s) return true;
  if (/^[«"„'\`]/.test(s)) return true;
  if (/^[a-zа-яё]/.test(s)) return true;
  const words = lower(s).split(/[^a-zа-я0-9]+/u).filter(Boolean);
  if (words.length === 0) return true;
  if (BAD_START_WORDS.has(words[0])) return true;
  const content = tokenize(s);
  if (content.length === 0) return true;
  const hasTopic = content.some((t) => topicWords.has(t));
  const hasSubject = content.some((t) => SUBJECT_WORDS.has(t));
  if (!hasTopic && !hasSubject) return true;
  // голый ID без названия/предиката: строка состоит только из ID и пары служебных слов
  if (/^[A-Z]{2,6}-\d+(?:-SUB-\d+)?\s*$/.test(s)) return true;
  return false;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function isEcho(hint: string, title: string, description: string | null): boolean {
  const h = lower(hint.trim());
  const t = lower(title.trim());
  const d = lower((description ?? '').trim());
  if (!h) return false;
  if (h === t || (d && h === d)) return true;
  const hTokens = new Set(tokenize(h));
  if (hTokens.size === 0) return false;
  const tTokens = new Set(tokenize(t));
  const dTokens = new Set(tokenize(d));
  if (jaccard(hTokens, tTokens) >= 0.6) return true;
  if (dTokens.size > 0 && jaccard(hTokens, dTokens) >= 0.65) return true;
  const union = new Set([...tTokens, ...dTokens]);
  if (union.size > 0) {
    let allIn = true;
    for (const x of hTokens) {
      if (!union.has(x)) { allIn = false; break; }
    }
    if (allIn) return true;
  }
  return false;
}

export interface ExtractedRefs {
  ids: string[];
  numbers: number[];
}

export function extractRefs(text: string): ExtractedRefs {
  const ids: string[] = [];
  for (const m of text.matchAll(TASK_ID_RE)) ids.push(m[0].toUpperCase());
  for (const m of text.matchAll(UUID_RE)) ids.push(m[0].toLowerCase());
  // ID/UUID исключаем из текста перед извлечением чисел, чтобы ONIT-57 не давал -57/57
  const rest = text
    .replace(/[A-Z]{2,6}-\d+(?:-SUB-\d+)?/gi, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ');
  const numbers: number[] = [];
  for (const m of rest.matchAll(NUMBER_RE)) {
    const n = Number(m[0].replace(',', '.'));
    if (Number.isFinite(n)) numbers.push(n);
  }
  return { ids: unique(ids), numbers: unique(numbers) };
}

export function isGrounded(hint: string, ctx: GroundingContext): boolean {
  const { ids, numbers } = extractRefs(hint);
  for (const id of ids) {
    if (!ctx.allowedIds.has(id)) return false;
  }
  for (const n of numbers) {
    const ok = ctx.numbers.some((c) => Math.abs(c - n) <= 0.005);
    if (!ok) return false;
  }
  return true;
}

export function reasonsToNullReason(reasons: string[]): string {
  if (reasons.length === 0) return 'model_null';
  const uniq = unique(reasons);
  if (uniq.length === 1) return uniq[0];
  return 'rejected_all';
}
