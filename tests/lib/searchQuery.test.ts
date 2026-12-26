import { describe, it, expect } from 'vitest';
import { parseSearchQuery } from '@core/searchQuery';

const WORKERS = [
  { id: 'w-self', displayName: 'kitamoru', sourceId: 'profile-1' },
  { id: 'w-petya', displayName: 'Петя', sourceId: 'profile-2' },
  { id: 'w-ivan', displayName: 'Иван Петров', sourceId: 'profile-3' },
];
const CTX = { workers: WORKERS, currentProfileId: 'profile-1' };

describe('parseSearchQuery — люди', () => {
  it('«kitamoru» → задачи, где человек участвует в любой роли', () => {
    const res = parseSearchQuery('kitamoru', CTX);
    expect(res.textQuery).toBe('');
    expect(res.filters).toEqual({ involved_worker_ids: ['w-self'] });
    expect(res.intents).toContain('person:w-self');
  });

  it('«@kitamoru» тоже распознаётся', () => {
    const res = parseSearchQuery('@kitamoru', CTX);
    expect(res.filters.involved_worker_ids).toEqual(['w-self']);
    expect(res.textQuery).toBe('');
  });

  it('«мои просроченные» → мой воркер + overdue', () => {
    const res = parseSearchQuery('мои просроченные', CTX);
    expect(res.textQuery).toBe('');
    expect(res.filters).toEqual({
      involved_worker_ids: ['w-self'],
      deadline_state: 'overdue',
    });
  });

  it('«просроченные задачи Пети» → overdue + воркер Пети (склонение имени)', () => {
    const res = parseSearchQuery('просроченные задачи Пети', CTX);
    expect(res.textQuery).toBe('');
    expect(res.filters).toEqual({
      involved_worker_ids: ['w-petya'],
      deadline_state: 'overdue',
    });
  });

  it('полное имя в падеже («Ивану Петрову»)', () => {
    const res = parseSearchQuery('Ивану Петрову', CTX);
    expect(res.filters.involved_worker_ids).toEqual(['w-ivan']);
    expect(res.textQuery).toBe('');
  });

  it('«покажи мои задачи» → мои, служебные слова вырезаны', () => {
    const res = parseSearchQuery('покажи мои задачи', CTX);
    expect(res.textQuery).toBe('');
    expect(res.filters.involved_worker_ids).toEqual(['w-self']);
  });
});

describe('parseSearchQuery — текст + интенты', () => {
  it('«отчёт kitamoru» оставляет текст «отчёт» и фильтр по человеку', () => {
    const res = parseSearchQuery('отчёт kitamoru', CTX);
    expect(res.textQuery).toBe('отчёт');
    expect(res.filters.involved_worker_ids).toEqual(['w-self']);
  });

  it('#тег вырезается в tags', () => {
    const res = parseSearchQuery('#срочно kitamoru', CTX);
    expect(res.textQuery).toBe('');
    expect(res.filters).toEqual({
      tags: ['срочно'],
      involved_worker_ids: ['w-self'],
    });
  });

  it('статусы, дедлайны, приоритеты, без исполнителя', () => {
    expect(parseSearchQuery('в работе', CTX).filters.columns).toEqual(['in_progress']);
    expect(parseSearchQuery('на проверке', CTX).filters.columns).toEqual(['review']);
    expect(parseSearchQuery('готово', CTX).filters.columns).toEqual(['done']);
    expect(parseSearchQuery('сегодня', CTX).filters.deadline_state).toBe('today');
    expect(parseSearchQuery('на неделю', CTX).filters.deadline_state).toBe('week');
    expect(parseSearchQuery('без срока', CTX).filters.deadline_state).toBe('none');
    expect(parseSearchQuery('приоритет высокий', CTX).filters.priorities).toEqual(['high']);
    expect(parseSearchQuery('без исполнителя', CTX).filters.unassigned).toBe(true);
  });

  it('обычный текст без интентов не меняется', () => {
    const res = parseSearchQuery('поиск задач', CTX);
    expect(res).toEqual({ textQuery: 'поиск задач', filters: {}, intents: [] });
  });

  it('пустой запрос', () => {
    expect(parseSearchQuery('   ', CTX)).toEqual({ textQuery: '', filters: {}, intents: [] });
  });
});
