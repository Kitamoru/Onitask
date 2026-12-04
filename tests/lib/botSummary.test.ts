// Тесты чистой части /summary: границы московских суток и формат сообщения.
//
// Ожидания завязаны на явную зону Europe/Moscow, поэтому файл не зависит от
// TZ рантайма: на UTC-раннере (Vercel) ошибка «считать сутки по UTC» обязана
// ронять тесты, а не прятаться.

import { describe, it, expect } from 'vitest';
import {
  formatSummary,
  isAllDayOnDate,
  moscowDateKey,
  moscowDayBounds,
  moscowTime,
  SUMMARY_MAX_ITEMS,
  type SummaryEventInput,
  type SummaryTaskInput,
} from '../../src/lib/bot/summary';

const NOW = new Date('2026-12-04T09:00:00.000Z'); // 12:00 МСК, 4 декабря

function task(over: Partial<SummaryTaskInput> = {}): SummaryTaskInput {
  return {
    title: 'Задача',
    deadline: '2026-12-04T15:00:00.000Z',
    priority: 'medium',
    fullId: 'ALPHA-1',
    boardId: 'ws-1',
    boardName: 'Администрация',
    roles: ['исполнитель'],
    ...over,
  };
}

function event(over: Partial<SummaryEventInput> = {}): SummaryEventInput {
  return {
    title: 'Встреча',
    start_at: '2026-12-04T07:00:00.000Z',
    end_at: '2026-12-04T08:00:00.000Z',
    is_all_day: false,
    ...over,
  };
}

describe('moscowDayBounds', () => {
  it('сутки начинаются в полночь по Москве, а не по UTC', () => {
    const { start, end } = moscowDayBounds(NOW);
    expect(start.toISOString()).toBe('2026-12-03T21:00:00.000Z');
    expect(end.toISOString()).toBe('2026-12-04T21:00:00.000Z');
  });

  it('01:00 МСК относится к сегодняшним суткам, хотя по UTC это ещё вчера', () => {
    // Регрессия: при расчёте по UTC событие на 01:00 МСК попадало во «вчера».
    const { start, end } = moscowDayBounds(new Date('2026-12-03T22:00:00.000Z'));
    expect(start.toISOString()).toBe('2026-12-03T21:00:00.000Z');
    expect(end.toISOString()).toBe('2026-12-04T21:00:00.000Z');
  });

  it('00:00 МСК следующего дня открывает новые сутки', () => {
    const { start } = moscowDayBounds(new Date('2026-12-04T21:00:00.000Z'));
    expect(start.toISOString()).toBe('2026-12-04T21:00:00.000Z');
  });
});

describe('moscowDateKey / moscowTime', () => {
  it('время и дата показываются по Москве', () => {
    expect(moscowTime('2026-12-04T07:30:00.000Z')).toBe('10:30');
    expect(moscowDateKey('2026-12-03T22:00:00.000Z')).toBe('2026-12-04');
  });
});

describe('isAllDayOnDate', () => {
  it('вчерашнее событие «на весь день» не попадает в сегодня', () => {
    // All-day хранится полночью UTC: по интервалам оно «закончилось сегодня
    // в 00:00 UTC» и наивно попало бы в сводку.
    const yesterday = event({
      is_all_day: true,
      start_at: '2026-12-03T00:00:00.000Z',
      end_at: '2026-12-04T00:00:00.000Z',
    });
    expect(isAllDayOnDate(yesterday, '2026-12-04')).toBe(false);
    expect(isAllDayOnDate(yesterday, '2026-12-03')).toBe(true);
  });

  it('многодневное событие, накрывающее сегодня, попадает в сводку', () => {
    const multi = event({
      is_all_day: true,
      start_at: '2026-12-02T00:00:00.000Z',
      end_at: '2026-12-06T00:00:00.000Z',
    });
    expect(isAllDayOnDate(multi, '2026-12-04')).toBe(true);
    expect(isAllDayOnDate(multi, '2026-12-06')).toBe(false);
  });
});

describe('formatSummary', () => {
  it('нет ни событий, ни задач — одна строка «ничего не запланировано»', () => {
    const html = formatSummary({ now: NOW, events: [], assigned: [], others: [] });
    expect(html).toContain('Сегодня ничего не запланировано.');
    expect(html).not.toContain('События');
    expect(html).not.toContain('Мои задачи');
    expect(html).not.toContain('Постановщик / ревьюер');
  });

  it('событий нет, но задачи есть — «События отсутствуют» без заголовка секции', () => {
    const html = formatSummary({ now: NOW, events: [], assigned: [task()], others: [] });
    expect(html).toContain('События отсутствуют');
    expect(html).not.toContain('📅');
  });

  it('нет назначенных задач — секции «Мои задачи» не будет', () => {
    const html = formatSummary({
      now: NOW,
      events: [event()],
      assigned: [],
      others: [task({ roles: ['ревьюер'] })],
    });
    expect(html).not.toContain('Мои задачи');
    expect(html).toContain('Постановщик / ревьюер');
  });

  it('нет задач постановщика/ревьюера — второй секции не будет', () => {
    const html = formatSummary({ now: NOW, events: [], assigned: [task()], others: [] });
    expect(html).not.toContain('Постановщик / ревьюер');
    expect(html).toContain('Мои задачи');
  });

  it('события идут по времени, время — московское', () => {
    const html = formatSummary({
      now: NOW,
      events: [
        event({
          title: 'Поздняя',
          start_at: '2026-12-04T16:00:00.000Z',
          end_at: '2026-12-04T17:00:00.000Z',
        }),
        event({
          title: 'Ранняя',
          start_at: '2026-12-04T07:00:00.000Z',
          end_at: '2026-12-04T08:00:00.000Z',
        }),
      ],
      assigned: [],
      others: [],
    });
    expect(html.indexOf('Ранняя')).toBeLessThan(html.indexOf('Поздняя'));
    expect(html).toContain('10:00–11:00');
    expect(html).toContain('19:00–20:00');
  });

  it('событие на весь день показывается без времени', () => {
    const html = formatSummary({
      now: NOW,
      events: [
        event({
          title: 'Отпуск',
          is_all_day: true,
          start_at: '2026-12-04T00:00:00.000Z',
          end_at: '2026-12-05T00:00:00.000Z',
        }),
      ],
      assigned: [],
      others: [],
    });
    expect(html).toContain('весь день — Отпуск');
  });

  it('задачи группируются по доскам, у каждой — id и время дедлайна', () => {
    const html = formatSummary({
      now: NOW,
      events: [],
      assigned: [
        task({ title: 'Биллинг', fullId: 'ALPHA-12', deadline: '2026-12-04T15:00:00.000Z' }),
        task({
          title: 'Макет',
          fullId: 'BETA-3',
          boardId: 'ws-2',
          boardName: 'Маркетинг',
          deadline: '2026-12-04T12:00:00.000Z',
        }),
      ],
      others: [],
    });
    expect(html).toContain('Администрация');
    expect(html).toContain('Маркетинг');
    expect(html).toContain('ALPHA-12');
    expect(html).toContain('18:00');
    expect(html).toContain('15:00');
  });

  it('задачи постановщика/ревьюера — отдельной секцией с ролью', () => {
    const html = formatSummary({
      now: NOW,
      events: [],
      assigned: [],
      others: [task({ title: 'Согласовать', roles: ['ревьюер'] })],
    });
    expect(html).toContain('Постановщик / ревьюер');
    expect(html).toContain('(ревьюер)');
  });

  it('пользовательский текст экранируется', () => {
    const html = formatSummary({
      now: NOW,
      events: [event({ title: '<script>alert(1)</script>' })],
      assigned: [task({ title: 'A & B' })],
      others: [],
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('A &amp; B');
  });

  it('длинный список обрезается с хвостом «и ещё»', () => {
    const events = Array.from({ length: SUMMARY_MAX_ITEMS + 5 }, (_, i) =>
      event({
        title: `Событие ${i}`,
        start_at: `2026-12-04T0${i % 9}:00:00.000Z`,
        end_at: `2026-12-04T0${i % 9}:30:00.000Z`,
      })
    );
    const html = formatSummary({ now: NOW, events, assigned: [], others: [] });
    expect(html).toContain('…и ещё 5');
  });
});
