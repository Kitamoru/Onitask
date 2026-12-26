import { describe, it, expect } from 'vitest';
import {
  activeMentionIds,
  applyMention,
  filterMentionCandidates,
  getMentionQuery,
  splitMentionSegments,
} from '@/lib/mentions';

describe('getMentionQuery', () => {
  it('находит @запрос после пробела', () => {
    const text = 'Привет @Ив';
    expect(getMentionQuery(text, text.length)).toEqual({ start: 7, end: 10, query: 'Ив' });
  });

  it('находит пустой @ сразу после пробела', () => {
    expect(getMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' });
  });

  it('не считает e-mail упоминанием', () => {
    expect(getMentionQuery('foo@bar.ru', 10)).toBeNull();
  });

  it('не находит упоминание, если токен уже закрыт пробелом', () => {
    expect(getMentionQuery('@Иван ', 6)).toBeNull();
  });

  it('учитывает курсор в середине текста', () => {
    const text = 'Привет @Ив и всё';
    expect(getMentionQuery(text, 10)).toEqual({ start: 7, end: 10, query: 'Ив' });
    expect(getMentionQuery(text, text.length)).toBeNull();
  });
});

describe('applyMention', () => {
  it('заменяет @запрос на @Имя и добавляет пробел в конце', () => {
    const res = applyMention('Смотри @Ив', { start: 7, end: 10, query: 'Ив' }, 'Иван Петров');
    expect(res.text).toBe('Смотри @Иван Петров ');
    expect(res.caret).toBe(res.text.length);
    expect(res.token).toBe('@Иван Петров');
  });

  it('не плодит двойной пробел, если после запроса уже пробел', () => {
    const res = applyMention('@Ив и всё', { start: 0, end: 3, query: 'Ив' }, 'Иван');
    expect(res.text).toBe('@Иван и всё');
    expect(res.caret).toBe(6);
  });
});

describe('filterMentionCandidates', () => {
  const workers = [
    { id: 'w1', displayName: 'Анна Каренина' },
    { id: 'w2', displayName: 'Иван Петров' },
    { id: 'w3', displayName: 'Пётр' },
  ];

  it('фильтрует по подстроке без регистра и исключает себя', () => {
    expect(filterMentionCandidates(workers, 'ив', 'w1').map((w) => w.id)).toEqual(['w2']);
    expect(filterMentionCandidates(workers, '', 'w3').map((w) => w.id)).toEqual(['w1', 'w2']);
  });
});

describe('activeMentionIds', () => {
  const selected = [
    { id: 'w1', displayName: 'Анна' },
    { id: 'w2', displayName: 'Иван' },
  ];

  it('оставляет только упоминания, оставшиеся в тексте', () => {
    expect(activeMentionIds('Привет @Анна, вопрос', selected)).toEqual(['w1']);
    expect(activeMentionIds('Привет @Анна и @Иван', selected)).toEqual(['w1', 'w2']);
    expect(activeMentionIds('Без упоминаний', selected)).toEqual([]);
  });
});

describe('splitMentionSegments', () => {
  it('режет текст на обычные и упомянутые отрезки', () => {
    const segs = splitMentionSegments('Привет @Анна, срочно', ['Анна']);
    expect(segs).toEqual([
      { text: 'Привет ', isMention: false },
      { text: '@Анна', isMention: true },
      { text: ', срочно', isMention: false },
    ]);
  });

  it('предпочитает длинное имя короткому и экранирует спецсимволы', () => {
    const segs = splitMentionSegments('@Анна и @Анна (тест)', ['Анна', 'Анна (тест)']);
    expect(segs.filter((s) => s.isMention).map((s) => s.text)).toEqual(['@Анна', '@Анна (тест)']);
  });

  it('без имён возвращает один обычный отрезок', () => {
    expect(splitMentionSegments('текст', [])).toEqual([{ text: 'текст', isMention: false }]);
  });
});
