// supabase/functions/_shared/docKnowledge.ts
// Чистые функции базы знаний документов (идеи OntoShip/gitmark):
// frontmatter, Markdown-ссылки, ссылки на задачи, секреты, линт и разбиение
// на секции по заголовкам. Модуль без зависимостей и без Deno/Node API —
// используется и Next.js-роутами, и Supabase Edge Function doc-process.

export type FindingSeverity = 'error' | 'warning' | 'info';

export interface DocFinding {
  code: string;
  severity: FindingSeverity;
  message: string;
  line_no: number | null;
  section: string | null;
}

export interface ParsedDocument {
  title: string;
  description: string | null;
  docType: string | null;
  docStatus: string | null;
  trust: string | null;
  staleAfter: string | null;
  tags: string[];
  frontmatter: Record<string, unknown>;
  body: string;
  frontmatterError: string | null;
}

export interface ExtractedLink {
  targetKind: 'doc' | 'task' | 'external' | 'unknown';
  targetRef: string;
  relationType: string;
}

export interface LintSummary {
  errors: number;
  warnings: number;
  secrets: number;
}

export interface DocumentLintResult {
  parsed: ParsedDocument;
  findings: DocFinding[];
  links: ExtractedLink[];
  summary: LintSummary;
}

export interface MarkdownSection {
  content: string;
  headingPath: string[];
  section: string;
}

const FRONTMATTER_FENCE = /^---[ \t]*$/;

function stripQuotes(value: string): string {
  const s = value.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function splitInlineList(inner: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (!s) return '';
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1);
  }
  const lower = s.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (lower === 'null' || lower === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(s) && !/^0\d/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1);
    if (!inner.trim()) return [];
    return splitInlineList(inner).map(parseScalar);
  }
  return stripQuotes(s);
}

export function parseFrontmatter(raw: string): {
  data: Record<string, unknown>;
  body: string;
  error: string | null;
} {
  const text = raw.replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) {
    return { data: {}, body: text, error: null };
  }
  const lines = text.split('\n');
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (FRONTMATTER_FENCE.test(trimmed) || trimmed === '...') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return {
      data: {},
      body: text,
      error: 'Не закрыт блок frontmatter (---)',
    };
  }

  const data: Record<string, unknown> = {};
  let currentKey: string | null = null;
  let firstErrorLine: number | null = null;

  for (let i = 1; i < closeIdx; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const listMatch = /^\s*-\s*(.*)$/.exec(line);
    if (listMatch && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      (data[currentKey] as unknown[]).push(parseScalar(listMatch[1]));
      continue;
    }

    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) {
      if (firstErrorLine === null) firstErrorLine = i + 1;
      currentKey = null;
      continue;
    }

    const key = kv[1];
    const valueRaw = kv[2];
    if (valueRaw.trim() === '') {
      data[key] = [];
      currentKey = key;
    } else {
      data[key] = parseScalar(valueRaw);
      currentKey = null;
    }
  }

  return {
    data,
    body: lines.slice(closeIdx + 1).join('\n'),
    error: firstErrorLine ? `Некорректная строка frontmatter: ${firstErrorLine}` : null,
  };
}

function firstHeading(body: string): string | null {
  const m = /^#\s+(.+?)\s*#*\s*$/m.exec(body);
  return m ? m[1].trim() : null;
}

function filenameTitle(filename: string): string {
  const base = filename.split('/').pop() ?? filename;
  return base.replace(/\.(md|markdown|txt)$/i, '').trim() || base;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

function normalizeTags(raw: unknown): string[] {
  const values: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? splitInlineList(raw.replace(/^\[|\]$/g, ''))
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const tag = String(value ?? '').trim().replace(/^#/, '');
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 30) break;
  }
  return result;
}

function parseIsoDate(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  if (d.toISOString().slice(0, 10) !== raw) return null;
  return raw;
}

export function parseDocument(filename: string, raw: string): ParsedDocument {
  const fm = parseFrontmatter(raw);
  const data = fm.data;
  const title =
    asString(data.title) ?? firstHeading(fm.body) ?? filenameTitle(filename);
  const staleRaw = data.stale_after ?? data.staleAfter;
  const staleAfter = parseIsoDate(staleRaw);
  let frontmatterError = fm.error;
  if (staleRaw !== undefined && staleRaw !== null && staleRaw !== '' && !staleAfter) {
    frontmatterError = frontmatterError ?? 'Поле stale_after должно быть датой YYYY-MM-DD';
  }

  return {
    title,
    description: asString(data.description),
    docType: asString(data.type) ?? asString(data.doc_type),
    docStatus: asString(data.status) ?? asString(data.doc_status),
    trust: asString(data.trust),
    staleAfter,
    tags: normalizeTags(data.tags),
    frontmatter: data,
    body: fm.body,
    frontmatterError,
  };
}

function maskSecret(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return '***';
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function looksLikePlaceholder(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < 8) return true;
  if (
    /(example|placeholder|your[_-]?|changeme|dummy|sample|replace[_-]?me|xxx|\.\.\.)/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^[x*._-]+$/i.test(trimmed)) return true;
  if (new Set(trimmed).size <= 3) return true;
  return false;
}

interface SecretPattern {
  kind: string;
  severity: 'high' | 'medium';
  regex: RegExp;
  tokenFrom?: (match: RegExpExecArray) => string;
}

const SECRET_PATTERNS: SecretPattern[] = [
  {
    kind: 'private_key',
    severity: 'high',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    kind: 'aws_access_key',
    severity: 'high',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'github_token',
    severity: 'high',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g,
  },
  {
    kind: 'openai_key',
    severity: 'high',
    regex: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'stripe_key',
    severity: 'high',
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  },
  {
    kind: 'google_api_key',
    severity: 'high',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: 'slack_token',
    severity: 'high',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    kind: 'telegram_bot_token',
    severity: 'high',
    regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
  },
  {
    kind: 'jwt',
    severity: 'medium',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: 'bearer_token',
    severity: 'medium',
    regex: /\bBearer\s+([A-Za-z0-9._~+\/-]{20,}=*)/gi,
    tokenFrom: (match) => match[1] ?? match[0],
  },
  {
    kind: 'credential_assignment',
    severity: 'medium',
    regex:
      /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["']?([^\s"',;]{6,})/gi,
    tokenFrom: (match) => match[1] ?? match[0],
  },
];

export function findSecretFindings(text: string): DocFinding[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const findings: DocFinding[] = [];

  lines.forEach((line, index) => {
    const lineFindings: DocFinding[] = [];
    for (const pattern of SECRET_PATTERNS) {
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.regex.exec(line)) !== null) {
        const token = pattern.tokenFrom ? pattern.tokenFrom(match) : match[0];
        if (looksLikePlaceholder(token)) continue;
        lineFindings.push({
          code: pattern.severity === 'high' ? 'secret_detected' : 'secret_warning',
          severity: pattern.severity === 'high' ? 'error' : 'warning',
          message: `Похоже на секрет (${pattern.kind}): ${maskSecret(token)}`,
          line_no: index + 1,
          section: null,
        });
        if (match[0].length === 0) pattern.regex.lastIndex++;
      }
    }
    const hasHigh = lineFindings.some((finding) => finding.severity === 'error');
    const seen = new Set<string>();
    for (const finding of lineFindings) {
      if (hasHigh && finding.severity !== 'error') continue;
      const key = `${finding.code}:${finding.message}:${finding.line_no}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  });

  return findings;
}

export function normalizeDocRef(value: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  })();
  const base = decoded.split('/').pop() ?? decoded;
  return base.trim().toLowerCase();
}

export function extractLinks(
  markdown: string,
  taskPrefix?: string | null,
): ExtractedLink[] {
  const links = new Map<string, ExtractedLink>();
  const add = (
    targetKind: ExtractedLink['targetKind'],
    targetRef: string,
    relationType: string,
  ) => {
    const ref = targetRef.trim();
    if (!ref) return;
    const key = `${targetKind}:${ref.toLowerCase()}`;
    if (!links.has(key)) {
      links.set(key, { targetKind, targetRef: ref, relationType });
    }
  };

  const mdRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdRe.exec(markdown)) !== null) {
    const rawTarget = match[1].trim();
    if (!rawTarget || rawTarget.startsWith('#')) continue;
    if (/^(?:https?:|mailto:|tel:|data:)/i.test(rawTarget)) {
      add('external', rawTarget, 'links_to');
      continue;
    }
    const withoutAnchor = rawTarget.split('#')[0].split('?')[0];
    let target = withoutAnchor;
    try {
      target = decodeURIComponent(withoutAnchor);
    } catch {
      /* keep raw */
    }
    const base = target.split('/').pop() ?? target;
    if (!base.trim()) continue;
    add('doc', base.trim(), 'links_to');
  }

  const wikiRe = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  while ((match = wikiRe.exec(markdown)) !== null) {
    const base = match[1].trim().split('/').pop() ?? match[1].trim();
    if (base) add('doc', base, 'links_to');
  }

  const prefix = taskPrefix?.trim();
  if (prefix) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const taskRe = new RegExp(`\\b${escaped}-\\d+\\b`, 'g');
    while ((match = taskRe.exec(markdown)) !== null) {
      add('task', match[0], 'mentions_task');
    }
  }

  return [...links.values()];
}

export function summarizeFindings(findings: DocFinding[]): LintSummary {
  let errors = 0;
  let warnings = 0;
  let secrets = 0;
  for (const finding of findings) {
    if (finding.severity === 'error') errors++;
    else if (finding.severity === 'warning') warnings++;
    if (finding.code.startsWith('secret_')) secrets++;
  }
  return { errors, warnings, secrets };
}

export interface LintDocumentParams {
  filename: string;
  raw: string;
  knownDocNames?: Iterable<string>;
  taskPrefix?: string | null;
  today?: string;
}

export function lintDocument(params: LintDocumentParams): DocumentLintResult {
  const parsed = parseDocument(params.filename, params.raw);
  const findings: DocFinding[] = [];

  if (parsed.frontmatterError) {
    findings.push({
      code: 'frontmatter_invalid',
      severity: 'warning',
      message: parsed.frontmatterError,
      line_no: null,
      section: null,
    });
  }

  findings.push(...findSecretFindings(params.raw));

  const links = extractLinks(parsed.body, params.taskPrefix);

  const known = new Set<string>();
  if (params.knownDocNames) {
    for (const name of params.knownDocNames) {
      const normalized = normalizeDocRef(name);
      if (!normalized) continue;
      known.add(normalized);
      const withoutExt = normalized.replace(/\.(md|markdown|txt)$/i, '');
      if (withoutExt) known.add(withoutExt);
    }
  }

  if (known.size > 0) {
    for (const link of links) {
      if (link.targetKind !== 'doc') continue;
      const target = normalizeDocRef(link.targetRef);
      if (
        !known.has(target) &&
        !known.has(`${target}.md`) &&
        !known.has(`${target}.txt`)
      ) {
        findings.push({
          code: 'broken_link',
          severity: 'warning',
          message: `Ссылка на документ «${link.targetRef}» не найдена`,
          line_no: null,
          section: null,
        });
      }
    }
  }

  if (parsed.staleAfter) {
    const today = params.today ?? new Date().toISOString().slice(0, 10);
    if (parsed.staleAfter < today) {
      findings.push({
        code: 'stale_document',
        severity: 'warning',
        message: `Документ устарел после ${parsed.staleAfter}`,
        line_no: null,
        section: null,
      });
    }
  }

  if (!parsed.body.trim()) {
    findings.push({
      code: 'empty_document',
      severity: 'error',
      message: 'Документ пуст',
      line_no: null,
      section: null,
    });
  }

  return {
    parsed,
    findings,
    links,
    summary: summarizeFindings(findings),
  };
}

export function splitMarkdownSections(text: string): MarkdownSection[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const sections: MarkdownSection[] = [];
  let stack: Array<{ level: number; title: string }> = [];
  let currentLines: string[] = [];
  let currentPath: string[] = [];
  let currentSection = '';

  const flush = () => {
    const content = currentLines.join('\n').trim();
    if (content) {
      sections.push({
        content,
        headingPath: [...currentPath],
        section: currentSection,
      });
    }
  };

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      const title = heading[2].trim();
      stack = stack.filter((item) => item.level < level);
      stack.push({ level, title });
      currentPath = stack.map((item) => item.title);
      currentSection = title;
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  flush();

  if (sections.length === 0 && text.trim()) {
    return [{ content: text.trim(), headingPath: [], section: '' }];
  }
  return sections;
}

export function buildChunkMetaHeaders(
  section: MarkdownSection,
): Record<string, unknown> {
  const headers: Record<string, unknown> = { source_origin: 'doc_rag' };
  if (section.headingPath[0]) headers.h1 = section.headingPath[0];
  if (section.headingPath[1]) headers.h2 = section.headingPath[1];
  if (section.headingPath.length > 0) {
    headers.heading_path = section.headingPath.join(' > ');
  }
  if (section.section) headers.section = section.section;
  return headers;
}
