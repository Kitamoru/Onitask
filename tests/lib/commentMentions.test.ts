import { describe, it, expect } from 'vitest';
import { MAX_COMMENT_MENTIONS, parseMentionIds, withoutAuthor } from '@core/commentMentions';

const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';

describe('parseMentionIds', () => {
  it('пустое значение — валидный пустой список', () => {
    expect(parseMentionIds(undefined)).toEqual({ ok: true, ids: [] });
    expect(parseMentionIds([])).toEqual({ ok: true, ids: [] });
  });

  it('нормализует регистр и убирает дубли', () => {
    expect(parseMentionIds([ID_1, ID_1.toUpperCase()])).toEqual({ ok: true, ids: [ID_1] });
    expect(parseMentionIds([ID_2])).toEqual({ ok: true, ids: [ID_2.toLowerCase()] });
  });

  it('отклоняет не-массив и не-UUID', () => {
    expect(parseMentionIds('nope').ok).toBe(false);
    expect(parseMentionIds(['nope']).ok).toBe(false);
    expect(parseMentionIds([123]).ok).toBe(false);
  });

  it('ограничивает количество упоминаний', () => {
    const tooMany = Array.from({ length: MAX_COMMENT_MENTIONS + 1 }, (_, i) => {
      const suffix = String(i + 1).padStart(12, '0');
      return `00000000-0000-4000-8000-${suffix}`;
    });
    expect(parseMentionIds(tooMany).ok).toBe(false);
  });
});

describe('withoutAuthor', () => {
  it('исключает автора из списка упоминаний', () => {
    expect(withoutAuthor([ID_1, ID_2], ID_2)).toEqual([ID_1]);
    expect(withoutAuthor([ID_1], '11111111-1111-4111-8111-111111111111')).toEqual([]);
    expect(withoutAuthor([ID_1], null)).toEqual([ID_1]);
  });
});
