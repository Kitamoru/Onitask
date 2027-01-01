import { describe, expect, it } from 'vitest';
import {
  MAX_EMBEDDING_CHARS,
  truncateForEmbedding,
} from '../../supabase/functions/_shared/embeddingInput';

describe('truncateForEmbedding — окно e5-large (512 токенов)', () => {
  it('короткий текст возвращает без изменений', () => {
    const text = 'passage: Починить парсер';
    expect(truncateForEmbedding(text)).toBe(text);
  });

  it('регрессия 400 от NeuralDeep: длинное описание задачи обрезается до лимита', () => {
    // Тексты зависших задач доходили до ~1881 символа и не влезали в окно.
    const input = `passage: ${'очень длинное описание задачи '.repeat(60)}`;
    expect(input.length).toBeGreaterThan(1800);
    const out = truncateForEmbedding(input);
    expect(out.length).toBeLessThanOrEqual(MAX_EMBEDDING_CHARS);
    expect(out.startsWith('passage: ')).toBe(true);
  });

  it('режет по границе слова, когда пробел близко к лимиту', () => {
    const input = 'слово '.repeat(200);
    const out = truncateForEmbedding(input, 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith('слово')).toBe(true);
    expect(input.slice(0, out.length)).toBe(out);
  });

  it('жёстко режет сплошной текст без пробелов', () => {
    const out = truncateForEmbedding('x'.repeat(2000), 200);
    expect(out).toBe('x'.repeat(200));
  });

  it('fallback-лимиты дают монотонно более короткий вход', () => {
    const input = `passage: ${'текст '.repeat(500)}`;
    let prev = input.length;
    for (const limit of [900, 600, 400, 250, 120]) {
      const out = truncateForEmbedding(input, limit);
      expect(out.length).toBeLessThanOrEqual(limit);
      expect(out.length).toBeLessThanOrEqual(prev);
      prev = out.length;
    }
  });

  it('неположительный лимит даёт пустую строку', () => {
    expect(truncateForEmbedding('passage: abc', 0)).toBe('');
    expect(truncateForEmbedding('passage: abc', -5)).toBe('');
  });
});
