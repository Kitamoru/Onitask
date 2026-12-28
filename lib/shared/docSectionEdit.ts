// lib/shared/docSectionEdit.ts
// Чистое редактирование Markdown-секций документа KB для MCP update_doc_section.
// Не трогает frontmatter и остальные разделы; сохраняет EOL и trailing newline.

export type SectionEditMode = 'append' | 'replace';

export type DocSectionEditErrorCode =
  | 'invalid_heading'
  | 'invalid_content'
  | 'heading_in_content'
  | 'frontmatter_in_content'
  | 'frontmatter_unclosed'
  | 'heading_not_found'
  | 'ambiguous_heading';

export interface EditMarkdownSectionOptions {
  heading: string;
  mode: SectionEditMode;
  content: string;
}

export type DocSectionEditResult =
  | {
      ok: true;
      raw: string;
      changed: boolean;
      charsAdded: number;
      sectionChars: number;
      headingPath: string[];
    }
  | { ok: false; code: DocSectionEditErrorCode; message: string };

export const MAX_SECTION_CONTENT_BYTES = 4096;
export const MAX_HEADING_LENGTH = 120;
export const RECOMMENDED_SECTION_CHARS = 1200;
export const SECTION_WARN_CHARS = 2400;

interface HeadingNode {
  level: number;
  title: string;
  line: number;
  bodyStart: number;
  bodyEnd: number;
  path: string[];
}

function normalizeHeadingTitle(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function parseTargetHeading(raw: string): string[] | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.length > MAX_HEADING_LENGTH || /[\r\n]/.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split('>').map((part) => normalizeHeadingTitle(part));
  if (parts.length === 0 || parts.some((part) => !part || /^#/.test(part))) return null;
  return parts;
}

function splitFrontmatter(text: string): { ok: true; frontmatter: string; body: string } | { ok: false; message: string } {
  if (!text.startsWith('---\n')) {
    return { ok: true, frontmatter: '', body: text };
  }
  const lines = text.split('\n');
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { ok: false, message: 'Frontmatter block is not closed.' };
  }
  return {
    ok: true,
    frontmatter: lines.slice(0, closeIdx + 1).join('\n'),
    body: lines.slice(closeIdx + 1).join('\n'),
  };
}

function fenceInfo(line: string): { char: string; len: number } | null {
  const match = /^\s*(\x60{3,}|\x7e{3,})/.exec(line);
  if (!match) return null;
  return { char: match[1][0], len: match[1].length };
}

function scanHeadings(lines: string[]): HeadingNode[] {
  const raw: Array<{ level: number; title: string; line: number }> = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = fenceInfo(line);
    if (fence) {
      if (!fenceChar) {
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      raw.push({
        level: heading[1].length,
        title: normalizeHeadingTitle(heading[2]),
        line: i,
      });
    }
  }

  const nodes: HeadingNode[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    while (stack.length > 0 && stack[stack.length - 1].level >= item.level) {
      stack.pop();
    }
    stack.push({ level: item.level, title: item.title });
    const path = stack.map((entry) => entry.title);
    let bodyEnd = lines.length;
    for (let j = i + 1; j < raw.length; j++) {
      if (raw[j].level <= item.level) {
        bodyEnd = raw[j].line;
        break;
      }
    }
    nodes.push({
      level: item.level,
      title: item.title,
      line: item.line,
      bodyStart: item.line + 1,
      bodyEnd,
      path,
    });
  }
  return nodes;
}

function normalizeContent(raw: string): { ok: true; text: string } | { ok: false; code: DocSectionEditErrorCode; message: string } {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) {
    return { ok: false, code: 'invalid_content', message: 'content must not be empty.' };
  }
  if (new TextEncoder().encode(text).length > MAX_SECTION_CONTENT_BYTES) {
    return {
      ok: false,
      code: 'invalid_content',
      message: 'content must be at most ' + MAX_SECTION_CONTENT_BYTES + ' bytes.',
    };
  }
  const lines = text.split('\n');
  if (lines[0].trim() === '---') {
    return {
      ok: false,
      code: 'frontmatter_in_content',
      message: 'content must not start with a frontmatter delimiter (---).',
    };
  }
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const fence = fenceInfo(line);
    if (fence) {
      if (!fenceChar) {
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    if (/^#{1,2}\s+/.test(line)) {
      return {
        ok: false,
        code: 'heading_in_content',
        message: 'content must not contain # or ## headings; use ### or less, or start a new heading via the heading argument.',
      };
    }
  }
  return { ok: true, text };
}

function trimmedBlockLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end).map((line) => line.replace(/[ \t]+$/, ''));
}

function containsBlock(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j].trimEnd() !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

export function editMarkdownSection(
  raw: string,
  options: EditMarkdownSectionOptions,
): DocSectionEditResult {
  const parts = parseTargetHeading(options.heading);
  if (!parts) {
    return {
      ok: false,
      code: 'invalid_heading',
      message: 'heading must be a non-empty single-line text (or path "Parent > Child"), at most ' + MAX_HEADING_LENGTH + ' characters.',
    };
  }
  if (options.mode !== 'append' && options.mode !== 'replace') {
    return { ok: false, code: 'invalid_content', message: 'mode must be append or replace.' };
  }
  const normalizedContent = normalizeContent(options.content);
  if (!normalizedContent.ok) return normalizedContent;
  const contentLines = normalizedContent.text.split('\n');

  const original = String(raw ?? '');
  const usesCrlf = original.includes('\r\n');
  const normalizedRaw = original.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hadTrailingNewline = normalizedRaw.endsWith('\n');

  const split = splitFrontmatter(normalizedRaw);
  if (!split.ok) {
    return { ok: false, code: 'frontmatter_unclosed', message: split.message };
  }
  const { frontmatter, body } = split;
  const bodyLines = body.split('\n');
  const headings = scanHeadings(bodyLines);

  const matches = headings.filter(
    (node) =>
      node.level === parts.length + 1 &&
      node.level >= 2 &&
      node.path.length >= parts.length &&
      node.path
        .slice(-parts.length)
        .every((title, index) => title.toLowerCase() === parts[index].toLowerCase()),
  );

  if (matches.length > 1) {
    return {
      ok: false,
      code: 'ambiguous_heading',
      message: 'Heading path "' + parts.join(' > ') + '" matches ' + matches.length + ' sections; make headings unique.',
    };
  }

  let newBodyLines: string[];
  let finalHeadingPath: string[];
  let changed: boolean;
  let sectionChars: number;

  if (matches.length === 0) {
    if (options.mode === 'replace') {
      return {
        ok: false,
        code: 'heading_not_found',
        message: 'Section "' + parts.join(' > ') + '" not found.',
      };
    }
    if (parts.length > 1) {
      return {
        ok: false,
        code: 'heading_not_found',
        message: 'Parent section for "' + parts.join(' > ') + '" not found; create the top-level ## section first.',
      };
    }
    const head = trimmedBlockLines(bodyLines);
    newBodyLines = [
      ...head,
      ...(head.length > 0 ? [''] : []),
      '## ' + parts[0],
      '',
      ...trimmedBlockLines(contentLines),
      '',
    ];
    finalHeadingPath = [parts[0]];
    changed = true;
    sectionChars = trimmedBlockLines(contentLines).join('\n').length;
  } else {
    const node = matches[0];
    const existingLines = bodyLines.slice(node.bodyStart, node.bodyEnd);
    const existingTrimmed = trimmedBlockLines(existingLines);
    const contentTrimmed = trimmedBlockLines(contentLines);

    if (options.mode === 'replace') {
      if (existingTrimmed.length === contentTrimmed.length && existingTrimmed.every((line, i) => line === contentTrimmed[i])) {
        changed = false;
        newBodyLines = bodyLines;
        sectionChars = existingTrimmed.join('\n').length;
      } else {
        changed = true;
        newBodyLines = [
          ...bodyLines.slice(0, node.bodyStart),
          '',
          ...contentTrimmed,
          '',
          ...bodyLines.slice(node.bodyEnd),
        ];
        sectionChars = contentTrimmed.join('\n').length;
      }
    } else {
      if (containsBlock(existingTrimmed, contentTrimmed)) {
        changed = false;
        newBodyLines = bodyLines;
        sectionChars = existingTrimmed.join('\n').length;
      } else {
        changed = true;
        const merged = [...existingTrimmed, ...(existingTrimmed.length > 0 ? [''] : []), ...contentTrimmed];
        newBodyLines = [
          ...bodyLines.slice(0, node.bodyStart),
          '',
          ...merged,
          '',
          ...bodyLines.slice(node.bodyEnd),
        ];
        sectionChars = merged.join('\n').length;
      }
    }
    finalHeadingPath = node.path.slice(-parts.length);
  }

  if (!changed) {
    return {
      ok: true,
      raw: original,
      changed: false,
      charsAdded: 0,
      sectionChars,
      headingPath: finalHeadingPath,
    };
  }

  const joinedBody = newBodyLines.join('\n').replace(/\n{3,}/g, '\n\n');
  let result = frontmatter ? frontmatter + '\n' + joinedBody : joinedBody;
  if (hadTrailingNewline) {
    result = result.replace(/\n*$/, '\n');
  } else {
    result = result.replace(/\n+$/, '');
  }
  if (usesCrlf) result = result.replace(/\n/g, '\r\n');

  return {
    ok: true,
    raw: result,
    changed: true,
    charsAdded: normalizedContent.text.length,
    sectionChars,
    headingPath: finalHeadingPath,
  };
}
