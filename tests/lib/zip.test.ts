import { describe, expect, it } from 'vitest';
import { createZip, readZip } from '@core/server/zip';

describe('zip: KB-пакет документов', () => {
  it('пишет и читает архив roundtrip', () => {
    const zip = createZip([
      { name: 'README.md', data: Buffer.from('# База знаний', 'utf8') },
      { name: 'docs/guide.md', data: Buffer.from('Текст гайда', 'utf8') },
    ]);
    const entries = readZip(zip, { maxEntries: 10, maxTotalBytes: 1024 });
    expect(entries.map((e) => e.name)).toEqual(['README.md', 'docs/guide.md']);
    expect(entries[1].data.toString('utf8')).toBe('Текст гайда');
  });

  it('отклоняет path traversal и превышение лимитов', () => {
    const unsafe = createZip([{ name: '../evil.md', data: Buffer.from('x') }]);
    expect(() => readZip(unsafe, { maxEntries: 10, maxTotalBytes: 1024 })).toThrow('zip_unsafe_path');

    const big = createZip([{ name: 'big.md', data: Buffer.alloc(100, 1) }]);
    expect(() =>
      readZip(big, { maxEntries: 10, maxTotalBytes: 50, maxEntryBytes: 200 }),
    ).toThrow('zip_too_large');

    const many = createZip([
      { name: 'a.md', data: Buffer.from('a') },
      { name: 'b.md', data: Buffer.from('b') },
    ]);
    expect(() => readZip(many, { maxEntries: 1, maxTotalBytes: 1024 })).toThrow('zip_too_many_entries');
  });
});
