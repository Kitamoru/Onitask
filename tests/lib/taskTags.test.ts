import { describe, it, expect } from 'vitest';
import {
  addTaskTags,
  MAX_TASK_TAGS,
  MAX_TASK_TAG_LENGTH,
  normalizeTaskTags,
} from '@core/taskTags';

describe('normalizeTaskTags', () => {
  it('trim, снимает #, убирает пустые и дубли без учёта регистра', () => {
    expect(normalizeTaskTags([' #Срочно ', 'срочно', '', 'бекенд', 42, null])).toEqual([
      'Срочно',
      'бекенд',
    ]);
  });

  it('ограничивает длину тега и их количество', () => {
    const long = 'x'.repeat(MAX_TASK_TAG_LENGTH + 10);
    expect(normalizeTaskTags([long])[0].length).toBe(MAX_TASK_TAG_LENGTH);
    const many = Array.from({ length: MAX_TASK_TAGS + 5 }, (_, i) => `tag${i}`);
    expect(normalizeTaskTags(many)).toHaveLength(MAX_TASK_TAGS);
  });

  it('не-массив → пустой список', () => {
    expect(normalizeTaskTags('foo')).toEqual([]);
    expect(normalizeTaskTags(undefined)).toEqual([]);
  });
});

describe('addTaskTags', () => {
  it('добавляет несколько тегов через запятую', () => {
    expect(addTaskTags(['срочно'], 'бекенд, дизайн, срочно')).toEqual([
      'срочно',
      'бекенд',
      'дизайн',
    ]);
  });
});
