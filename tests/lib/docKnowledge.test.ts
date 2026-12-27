import { describe, expect, it } from 'vitest';
import {
  buildChunkMetaHeaders,
  extractLinks,
  findSecretFindings,
  lintDocument,
  parseDocument,
  splitMarkdownSections,
  summarizeFindings,
} from '@core/shared/docKnowledge';

describe('docKnowledge: frontmatter и метаданные', () => {
  it('разбирает frontmatter, теги и тело документа', () => {
    const raw = [
      '---',
      'title: Регламент релизов',
      'description: Как выпускать релизы',
      'type: runbook',
      'status: active',
      'trust: verified',
      'stale_after: 2027-01-01',
      'tags: [release, "ops", #deploy]',
      '---',
      '# Заголовок',
      'Текс документа.',
    ].join('\n');

    const doc = parseDocument('release.md', raw);

    expect(doc.title).toBe('Регламент релизов');
    expect(doc.description).toBe('Как выпускать релизы');
    expect(doc.docType).toBe('runbook');
    expect(doc.docStatus).toBe('active');
    expect(doc.trust).toBe('verified');
    expect(doc.staleAfter).toBe('2027-01-01');
    expect(doc.tags).toEqual(['release', 'ops', 'deploy']);
    expect(doc.body).toContain('# Заголовок');
    expect(doc.body).not.toContain('title: Регламент');
    expect(doc.frontmatterError).toBeNull();
  });

  it('поддерживает многострочный список тегов', () => {
    const raw = ['---', 'tags:', '  - alpha', '  - beta', '---', 'Текст'].join('\n');
    expect(parseDocument('a.md', raw).tags).toEqual(['alpha', 'beta']);
  });

  it('без frontmatter берёт H1, иначе имя файла', () => {
    expect(parseDocument('doc.md', '# Мой заголовок\nтекст').title).toBe('Мой заголовок');
    expect(parseDocument('release-notes.md', 'просто текст').title).toBe('release-notes');
  });

  it('незакрытый frontmatter даёт предупреждение, а не падение', () => {
    const raw = ['---', 'title: X', 'тело без закрытия'].join('\n');
    const doc = parseDocument('broken.md', raw);
    expect(doc.frontmatterError).toContain('frontmatter');
    expect(doc.body).toBe(raw);
  });
});

describe('docKnowledge: поиск секретов', () => {
  const awsKey = 'AKIA7F3K9Q2M8Z1P4R6T';
  const tgToken = '987654321:AbCdEfGhIjKlMnOpQrStUvWxYz012345678';
  const openAiKey = 'sk-proj-1234567890abcdefghijklmnop';
  const bearerToken = 'abcdefghijklmnopqrstuvwxyz123456';

  it('находит high-confidence секреты и маскирует значения', () => {
    const raw = [
      'Ключ AWS: ' + awsKey,
      'Бот: ' + tgToken,
      'OpenAI: ' + openAiKey,
      'Authorization: Bearer ' + bearerToken,
      'password: supersecret123',
    ].join('\n');

    const findings = findSecretFindings(raw);
    const high = findings.filter((f) => f.code === 'secret_detected');
    const medium = findings.filter((f) => f.code === 'secret_warning');

    expect(high.length).toBeGreaterThanOrEqual(3);
    expect(medium.length).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(findings);
    for (const secret of [awsKey, tgToken, openAiKey, bearerToken, 'supersecret123']) {
      expect(serialized).not.toContain(secret);
    }
    expect(findings.every((f) => f.line_no !== null)).toBe(true);
  });

  it('не считает секретом очевидные заглушки', () => {
    const raw = [
      'key: sk-xxxxxxxxxxxxxxxxxxxxxxxx',
      'token: your_token_here_123456',
      'password: changeme',
    ].join('\n');
    expect(findSecretFindings(raw)).toEqual([]);
  });
});

describe('docKnowledge: ссылки и линт', () => {
  it('извлекает ссылки на документы, внешние ссылки и задачи', () => {
    const md =
      '[Другой](docs/other.md#part) [Наружу](https://example.com/x) [[wiki-doc]] ONIT-42 и ONIT-99';
    const links = extractLinks(md, 'ONIT');
    expect(links).toEqual(
      expect.arrayContaining([
        { targetKind: 'doc', targetRef: 'other.md', relationType: 'links_to' },
        { targetKind: 'external', targetRef: 'https://example.com/x', relationType: 'links_to' },
        { targetKind: 'doc', targetRef: 'wiki-doc', relationType: 'links_to' },
        { targetKind: 'task', targetRef: 'ONIT-42', relationType: 'mentions_task' },
        { targetKind: 'task', targetRef: 'ONIT-99', relationType: 'mentions_task' },
      ]),
    );
  });

  it('сообщает о битых ссылках, устаревших и пустых документах', () => {
    const raw = [
      '---',
      'stale_after: 2020-01-01',
      '---',
      '[Есть](other.md) [Нет](missing.md)',
    ].join('\n');
    const result = lintDocument({
      filename: 'guide.md',
      raw,
      knownDocNames: ['other.md', 'guide.md'],
      today: '2026-12-27',
    });

    expect(result.parsed.staleAfter).toBe('2020-01-01');
    expect(result.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(['broken_link', 'stale_document']),
    );
    expect(result.findings.some((f) => f.message.includes('missing.md'))).toBe(true);
    expect(result.summary.warnings).toBeGreaterThanOrEqual(2);
  });

  it('пустой документ — ошибка линта, секрет учитывается в summary', () => {
    const empty = lintDocument({ filename: 'empty.md', raw: '---\ntitle: X\n---\n' });
    expect(empty.findings.some((f) => f.code === 'empty_document' && f.severity === 'error')).toBe(true);

    const secret = lintDocument({
      filename: 'secret.md',
      raw: 'Ключ: AKIA7F3K9Q2M8Z1P4R6T',
    });
    expect(secret.summary.errors).toBeGreaterThanOrEqual(1);
    expect(secret.summary.secrets).toBeGreaterThanOrEqual(1);
    expect(summarizeFindings(secret.findings)).toEqual(secret.summary);
  });
});

describe('docKnowledge: секции Markdown', () => {
  const md = [
    '# Гайд',
    'Вступление',
    '## Установка',
    'Поставьте пакет',
    '### Детали',
    'Подробности',
    '## Использование',
    'Запустите',
  ].join('\n');

  it('строит путь заголовков и контент секций', () => {
    const sections = splitMarkdownSections(md);
    expect(sections.map((s) => s.headingPath)).toEqual([
      ['Гайд'],
      ['Гайд', 'Установка'],
      ['Гайд', 'Установка', 'Детали'],
      ['Гайд', 'Использование'],
    ]);
    expect(sections[1].section).toBe('Установка');
    expect(sections[1].content).toContain('## Установка');
    expect(sections[1].content).toContain('Поставьте пакет');
  });

  it('формирует meta_headers для чанка', () => {
    const sections = splitMarkdownSections(md);
    const meta = buildChunkMetaHeaders(sections[2]);
    expect(meta).toMatchObject({
      source_origin: 'doc_rag',
      h1: 'Гайд',
      h2: 'Установка',
      heading_path: 'Гайд > Установка > Детали',
      section: 'Детали',
    });
  });
});
