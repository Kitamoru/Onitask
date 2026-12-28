import { describe, expect, it } from 'vitest';
import { editMarkdownSection } from '@core/shared/docSectionEdit';

const DOC = [
  '---',
  'title: Guide',
  'tags: [ops]',
  '---',
  '',
  '# Guide',
  '',
  '## Releases',
  '',
  '- old fact',
  '',
  '## Architecture > MCP',
  '',
  '- existing nested fact',
  '',
  '## Other',
  '',
  'keep me',
  '',
].join('\n');

describe('editMarkdownSection', () => {
  it('append добавляет пункт в существующую секцию и сохраняет остальное', () => {
    const r = editMarkdownSection(DOC, {
      heading: 'Releases',
      mode: 'append',
      content: '- new fact',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(true);
    expect(r.raw).toContain('## Releases\n\n- old fact\n\n- new fact\n\n## Architecture');
    expect(r.raw).toContain('title: Guide');
    expect(r.raw).toContain('keep me');
    expect(r.charsAdded).toBe('- new fact'.length);
  });

  it('append создаёт новый ## раздел, если его нет', () => {
    const r = editMarkdownSection('# Guide\n\n## A\n\n- one\n', {
      heading: 'December 2026',
      mode: 'append',
      content: '- event',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.raw).toContain('## December 2026\n\n- event');
    expect(r.headingPath).toEqual(['December 2026']);
  });

  it('replace заменяет тело секции и сохраняет заголовок', () => {
    const r = editMarkdownSection(DOC, {
      heading: 'Other',
      mode: 'replace',
      content: 'new body',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.raw).toContain('## Other\n\nnew body');
    expect(r.raw).not.toContain('keep me');
    expect(r.raw).toContain('- existing nested fact');
  });

  it('поддерживает вложенный путь H2 > H3', () => {
    const raw = '# Guide\n\n## Architecture\n\n### MCP\n\n- old\n\n### Other\n\nkeep\n';
    const r = editMarkdownSection(raw, {
      heading: 'Architecture > MCP',
      mode: 'append',
      content: '- new',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.raw).toContain('### MCP\n\n- old\n\n- new\n\n### Other');
    expect(r.headingPath).toEqual(['Architecture', 'MCP']);
  });

  it('повторный append того же блока ничего не меняет', () => {
    const r = editMarkdownSection(DOC, {
      heading: 'Releases',
      mode: 'append',
      content: '- old fact',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(false);
    expect(r.raw).toBe(DOC);
    expect(r.charsAdded).toBe(0);
  });

  it('ошибки: нет секции для replace, дубль заголовка, заголовки в content', () => {
    const missing = editMarkdownSection(DOC, { heading: 'Nope', mode: 'replace', content: 'x' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('heading_not_found');

    const dup = editMarkdownSection('# T\n\n## A\n\nx\n\n## A\n\ny\n', {
      heading: 'A',
      mode: 'append',
      content: 'z',
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe('ambiguous_heading');

    const heading = editMarkdownSection(DOC, { heading: 'Releases', mode: 'append', content: '## Bad' });
    expect(heading.ok).toBe(false);
    if (!heading.ok) expect(heading.code).toBe('heading_in_content');

    const fm = editMarkdownSection(DOC, { heading: 'Releases', mode: 'append', content: '---\ntitle: x' });
    expect(fm.ok).toBe(false);
    if (!fm.ok) expect(fm.code).toBe('frontmatter_in_content');
  });

  it('игнорирует заголовки внутри code fence и сохраняет CRLF', () => {
    const raw = '# T\r\n\r\n## S\r\n\r\n- old\r\n\r\n```\r\n## Not a heading\r\n```\r\n';
    const r = editMarkdownSection(raw, { heading: 'S', mode: 'append', content: '- new' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.raw).toContain('\r\n');
    expect(r.raw).toContain('## Not a heading');
    const r2 = editMarkdownSection(raw, { heading: 'Not a heading', mode: 'append', content: '- x' });
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.changed).toBe(true);
  });
});
