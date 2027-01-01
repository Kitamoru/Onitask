import { describe, expect, it } from 'vitest';
import {
  mergeClientTaskMetadata,
  sanitizeClientTaskMetadata,
} from '@/lib/taskClientMetadata';

describe('sanitizeClientTaskMetadata', () => {
  it('принимает external_links {label,url} и обрезает пробелы', () => {
    const res = sanitizeClientTaskMetadata({
      external_links: [{ label: ' Docs ', url: ' https://example.com/a ' }],
      review_pending: false,
      dispatch_blocked: true,
    });
    expect(res).toEqual({
      ok: true,
      hasChanges: true,
      metadata: { external_links: [{ label: 'Docs', url: 'https://example.com/a' }] },
    });
  });

  it('игнорирует не-объект и metadata без external_links (legacy-клиент)', () => {
    for (const input of [null, undefined, [], 'str', 42, {}, { review_pending: false }]) {
      expect(sanitizeClientTaskMetadata(input)).toEqual({ ok: true, hasChanges: false, metadata: {} });
    }
  });

  it('external_links: [] — валидное изменение (очистка ссылок)', () => {
    expect(sanitizeClientTaskMetadata({ external_links: [] })).toEqual({
      ok: true,
      hasChanges: true,
      metadata: { external_links: [] },
    });
  });

  it('отклоняет не-массив и невалидные элементы/URL/протокол', () => {
    const invalid = [
      { external_links: null },
      { external_links: 'https://example.com' },
      { external_links: [{ label: '', url: 'https://example.com' }] },
      { external_links: [{ label: 'x', url: '' }] },
      { external_links: [{ label: 'x', url: 'javascript:alert(1)' }] },
      { external_links: [{ label: 'x', url: 'ftp://example.com' }] },
      { external_links: [{ label: 'x', url: 'not-a-url' }] },
      { external_links: [{ label: 123, url: 'https://example.com' }] },
      { external_links: ['https://example.com'] },
    ];
    for (const input of invalid) {
      const res = sanitizeClientTaskMetadata(input);
      expect(res.ok).toBe(false);
    }
  });
});

describe('mergeClientTaskMetadata', () => {
  it('сохраняет серверные ключи и перезаписывает только external_links', () => {
    const existing = { review_pending: true, dispatch_blocked: true, last_fix_reason: 'x' };
    const merged = mergeClientTaskMetadata(existing, {
      external_links: [{ label: 'Docs', url: 'https://example.com' }],
    });
    expect(merged).toEqual({
      review_pending: true,
      dispatch_blocked: true,
      last_fix_reason: 'x',
      external_links: [{ label: 'Docs', url: 'https://example.com' }],
    });
  });

  it('не падает на null/не-объекте existing', () => {
    expect(mergeClientTaskMetadata(null, { external_links: [] })).toEqual({ external_links: [] });
    expect(mergeClientTaskMetadata('oops', { external_links: [] })).toEqual({ external_links: [] });
  });
});
