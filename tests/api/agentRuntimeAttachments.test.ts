// Tests for supabase/functions/agent-runtime/attachments.ts — pure validation.
// Паритет с lib/shared/attachments.ts (FILE-01): whitelist + магия байтов +
// лимиты. Проверяем, что невалидный файл отбрасывается с причиной, а не
// роняет прогон целиком.
import { describe, it, expect } from 'vitest';
import {
  reviewAttachments,
  MAX_ATTACHMENTS,
  MAX_ONE_BASE64_LENGTH,
  MAX_ONE_TEXT_LENGTH,
} from '../../supabase/functions/agent-runtime/attachments';

const bytesB64 = (bytes: number[]) =>
  Buffer.from(Uint8Array.from(bytes)).toString('base64');

const asciiB64 = (text: string) =>
  Buffer.from(text, 'utf8').toString('base64');

const PNG = bytesB64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PDF = asciiB64('%PDF-1.7\nstream');
const TXT = asciiB64('привет, мир');

describe('agent-runtime attachments: happy path', () => {
  it('нет attachments → пусто, без отказов', () => {
    expect(reviewAttachments(undefined)).toEqual({ accepted: [], rejected: [] });
    expect(reviewAttachments(null)).toEqual({ accepted: [], rejected: [] });
  });

  it('валидные файлы принимаются, caption сохраняется', () => {
    const review = reviewAttachments([
      { filename: 'chart.png', content_base64: PNG, caption: 'график' },
      { filename: 'report.pdf', content_base64: PDF },
      { filename: 'notes.txt', content_base64: TXT },
    ]);

    expect(review.rejected).toEqual([]);
    expect(review.accepted.map((a) => a.filename)).toEqual([
      'chart.png',
      'report.pdf',
      'notes.txt',
    ]);
    expect(review.accepted[0].caption).toBe('график');
    expect(review.accepted[1].caption).toBeUndefined();
  });

  it('не-массив → один отказ, не исключение', () => {
    const review = reviewAttachments('chart.png');
    expect(review.accepted).toEqual([]);
    expect(review.rejected).toHaveLength(1);
    expect(review.rejected[0].reason).toContain('must be an array');
  });
});

describe('agent-runtime attachments: каналы доставки', () => {
  // Канал storage_path (файл якобы уже в нашем бакете) удалён 2026-09-29.
  // Проверяем ровно то, что осталось после удаления: элемент с одним лишь
  // storage_path больше НЕ проходит как вложение — иначе возврат удалённой
  // ветки снова станет тихим (тест упал бы на accepted.length).
  it('storage_path без байтов больше не вложение, а отказ с причиной', () => {
    const review = reviewAttachments([
      { filename: 'otchet.xlsx', storage_path: 'ws-11111111-2222-3333-4444-555555555555/task-1/x' },
    ]);
    expect(review.accepted).toEqual([]);
    expect(review.rejected[0].reason).toBe(
      'neither source_path, content_base64 nor content_text',
    );
  });

  it('source_path принимается без байт', () => {
    const review = reviewAttachments([{ filename: 'otchet.xlsx', source_path: 'out/otchet.xlsx' }]);
    expect(review.rejected).toEqual([]);
    expect(review.accepted).toEqual([{ filename: 'otchet.xlsx', source_path: 'out/otchet.xlsx' }]);
  });

  it('base64-фолбэк продолжает работать: агент, который грузить не умеет', () => {
    const review = reviewAttachments([{ filename: 'note.txt', content_base64: TXT }]);
    expect(review.rejected).toEqual([]);
    expect(review.accepted).toHaveLength(1);
    expect(review.accepted[0].content_base64).toBeTruthy();
  });

  it('ни один канал не отменяет проверку расширения', () => {
    const review = reviewAttachments([
      { filename: 'payload.exe', source_path: 'out/payload.exe' },
      { filename: 'payload.exe', content_base64: TXT },
    ]);
    expect(review.accepted).toEqual([]);
    expect(review.rejected.map((r) => r.reason)).toEqual([
      'unsupported file type: exe',
      'unsupported file type: exe',
    ]);
  });
});

describe('agent-runtime attachments: отбраковка отдельного файла', () => {
  it('магия байтов: переименованный файл в .png не проходит', () => {
    const review = reviewAttachments([
      { filename: 'evil.png', content_base64: asciiB64('MZ\x90\x00 executable') },
    ]);
    expect(review.accepted).toEqual([]);
    expect(review.rejected[0]).toEqual({
      filename: 'evil.png',
      reason: 'content does not match declared type: png',
    });
  });

  it('расширение вне whitelist', () => {
    const review = reviewAttachments([
      { filename: 'script.svg', content_base64: asciiB64('<svg/>') },
    ]);
    expect(review.rejected[0].reason).toBe('unsupported file type: svg');
  });

  it('path-traversal в имени', () => {
    const review = reviewAttachments([
      { filename: '../../etc/passwd', content_base64: PDF },
    ]);
    expect(review.rejected[0].reason).toBe('invalid filename');
  });

  it('пустой content_base64 и NUL в текстовом файле', () => {
    const review = reviewAttachments([
      { filename: 'empty.txt', content_base64: '   ' },
      { filename: 'binary.txt', content_base64: bytesB64([0x61, 0x00, 0x62]) },
    ]);
    expect(review.rejected.map((r) => r.reason)).toEqual([
      'neither source_path, content_base64 nor content_text',
      'content does not match declared type: txt',
    ]);
  });

  it(`файл больше 2MB (base64) отбрасывается`, () => {
    const review = reviewAttachments([
      { filename: 'big.txt', content_base64: 'A'.repeat(MAX_ONE_BASE64_LENGTH + 4) },
    ]);
    expect(review.rejected[0]).toEqual({
      filename: 'big.txt',
      reason: 'file too large (base64 > 2MB)',
    });
  });

  it(`больше ${MAX_ATTACHMENTS} файлов — лишние отбрасываются`, () => {
    const raw = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, i) => ({
      filename: `file${i}.txt`,
      content_base64: TXT,
    }));
    const review = reviewAttachments(raw);
    expect(review.accepted).toHaveLength(MAX_ATTACHMENTS);
    expect(review.rejected.map((r) => r.reason)).toEqual([
      `more than ${MAX_ATTACHMENTS} files`,
      `more than ${MAX_ATTACHMENTS} files`,
    ]);
  });

  it('плохой элемент не мешает хорошему (частичный успех)', () => {
    const review = reviewAttachments([
      { filename: 'evil.png', content_base64: asciiB64('not a png') },
      { filename: 'good.pdf', content_base64: PDF },
    ]);
    expect(review.accepted.map((a) => a.filename)).toEqual(['good.pdf']);
    expect(review.rejected).toHaveLength(1);
  });
});

describe('agent-runtime attachments: текстовый канал (content_text)', () => {
  // Канал для агентов без файловых инструментов (обычный чат-эндпоинт):
  // настоящий xlsx они создать не могут, а CSV отдать текстом — могут.
  // base64 для текста втрое дороже по токенам и портится на длинных строках.
  it('csv/txt/md текстом принимаются без base64', () => {
    const review = reviewAttachments([
      { filename: 'compare.csv', content_text: 'Система;Цена\nADE Orca;100' },
      { filename: 'notes.md', content_text: '# Заголовок' },
    ]);

    expect(review.rejected).toEqual([]);
    expect(review.accepted).toEqual([
      { filename: 'compare.csv', content_text: 'Система;Цена\nADE Orca;100' },
      { filename: 'notes.md', content_text: '# Заголовок' },
    ]);
  });

  it('текст для бинарного типа отклоняется с понятной причиной', () => {
    // «Текстовый xlsx» — это битый файл с доверенным именем: xlsx текстом не
    // бывает, поэтому отказ, а не молчаливая запись в манифест.
    const review = reviewAttachments([{ filename: 'report.xlsx', content_text: 'a;b' }]);

    expect(review.accepted).toEqual([]);
    expect(review.rejected[0].reason).toBe(
      'content_text is only allowed for csv, txt, md (got xlsx)',
    );
  });

  it('NUL в тексте отклоняется той же проверкой, что и base64', () => {
    const review = reviewAttachments([{ filename: 'x.csv', content_text: 'a\u0000b' }]);

    expect(review.accepted).toEqual([]);
    expect(review.rejected[0].reason).toBe('content does not match declared type: csv');
  });

  it('пустой content_text не считается файлом', () => {
    const review = reviewAttachments([{ filename: 'x.csv', content_text: '   ' }]);

    expect(review.accepted).toEqual([]);
    expect(review.rejected[0].reason).toBe(
      'neither source_path, content_base64 nor content_text',
    );
  });

  it('текст длиннее потолка отклоняется', () => {
    const review = reviewAttachments([
      { filename: 'big.csv', content_text: 'a'.repeat(MAX_ONE_TEXT_LENGTH + 1) },
    ]);

    expect(review.accepted).toEqual([]);
    expect(review.rejected[0].reason).toMatch(/too large/);
  });

  it('source_path по-прежнему важнее текста', () => {
    const review = reviewAttachments([
      { filename: 'report.xlsx', source_path: 'out/report.xlsx', content_text: 'a;b' },
    ]);

    expect(review.accepted).toEqual([
      { filename: 'report.xlsx', source_path: 'out/report.xlsx' },
    ]);
  });
});
