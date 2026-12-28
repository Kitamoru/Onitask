import { describe, expect, it } from 'vitest';
import { iterateChunks } from '../../supabase/functions/_shared/docChunking';

/**
 * Регрессия: iterateChunks выдавал лишний хвостовой чанк, потому что после
 * последнего фрагмента (chunkEnd === text.length) всё равно сдвигал start на
 * chunkEnd - overlap. Короткий документ (< CHUNK_SIZE) индексировался двумя
 * чанками: целым и обрезанным хвостом. Починено в doc-process.
 */
describe('iterateChunks', () => {
  it('короткий текст (< size) даёт ровно один чанк без хвоста-дубля', () => {
    const text = 'Короткий документ про MCP и базу знаний.';
    const chunks = [...iterateChunks(text, 900, 180, 5)];
    expect(chunks).toEqual([text]);
  });

  it('текст ровно size не порождает пустой/хвостовой чанк', () => {
    const text = 'x'.repeat(100);
    const chunks = [...iterateChunks(text, 100, 20, 5)];
    expect(chunks).toEqual([text]);
  });

  it('длинный текст режется на чанки и заканчивается концом текста', () => {
    const text = 'abcdefghij '.repeat(15).trim();
    const chunks = [...iterateChunks(text, 100, 20, 5)];
    expect(chunks.length).toBe(2);
    expect(chunks[0].startsWith('abcdefghij')).toBe(true);
    expect(chunks[1].endsWith('abcdefghij')).toBe(true);
  });
});
