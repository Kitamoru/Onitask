import { describe, it, expect } from 'vitest';
import {
  MAX_RECURRENCE_OCCURRENCES,
  RECURRENCE_OPTIONS,
  RECURRENCE_RULES,
  buildRecurringOccurrences,
  buildWeeklyOccurrences,
  isEventRecurring,
  isRecurrenceOption,
  occurrenceRemoteEventId,
  recurrenceHorizonEnd,
  recurrenceOptionLabel,
  recurrenceRuleForOption,
  recurrenceStepDays,
  resolveRecurrenceOption,
} from '@core/calendarRecurrence';

const NOW = new Date('2026-12-26T12:00:00.000Z');

describe('recurrenceHorizonEnd', () => {
  it('берёт max(начало события, now) + 365 дней', () => {
    expect(recurrenceHorizonEnd(NOW.toISOString(), NOW).toISOString()).toBe('2027-12-26T12:00:00.000Z');
    const future = '2027-02-01T10:00:00.000Z';
    expect(recurrenceHorizonEnd(future, NOW).toISOString()).toBe('2028-02-01T10:00:00.000Z');
    const past = '2026-01-01T10:00:00.000Z';
    expect(recurrenceHorizonEnd(past, NOW).toISOString()).toBe('2027-12-26T12:00:00.000Z');
  });
});

describe('правила и варианты повторения', () => {
  it('варианты: none, daily, weekly, biweekly', () => {
    expect(RECURRENCE_OPTIONS).toEqual(['none', 'daily', 'weekly', 'biweekly']);
    expect(RECURRENCE_RULES).toEqual({
      daily: 'FREQ=DAILY',
      weekly: 'FREQ=WEEKLY',
      biweekly: 'FREQ=WEEKLY;INTERVAL=2',
    });
    expect(recurrenceRuleForOption('daily')).toBe('FREQ=DAILY');
    expect(recurrenceRuleForOption('biweekly')).toBe('FREQ=WEEKLY;INTERVAL=2');
  });

  it('resolveRecurrenceOption разбирает RRULE', () => {
    expect(resolveRecurrenceOption(null)).toBe('none');
    expect(resolveRecurrenceOption('')).toBe('none');
    expect(resolveRecurrenceOption('FREQ=DAILY')).toBe('daily');
    expect(resolveRecurrenceOption('FREQ=WEEKLY')).toBe('weekly');
    expect(resolveRecurrenceOption('FREQ=WEEKLY;INTERVAL=2')).toBe('biweekly');
    expect(resolveRecurrenceOption('FREQ=WEEKLY;INTERVAL=1')).toBe('weekly');
    expect(resolveRecurrenceOption('RRULE:FREQ=DAILY')).toBe('daily');
  });

  it('шаг и подписи', () => {
    expect(recurrenceStepDays('FREQ=DAILY')).toBe(1);
    expect(recurrenceStepDays('FREQ=WEEKLY')).toBe(7);
    expect(recurrenceStepDays('FREQ=WEEKLY;INTERVAL=2')).toBe(14);
    expect(recurrenceOptionLabel('none')).toBe('Не повторяется');
    expect(recurrenceOptionLabel('daily')).toBe('Каждый день');
    expect(recurrenceOptionLabel('weekly')).toBe('Раз в неделю');
    expect(recurrenceOptionLabel('biweekly')).toBe('Раз в две недели');
  });

  it('isRecurrenceOption отсекает мусор', () => {
    expect(isRecurrenceOption('daily')).toBe(true);
    expect(isRecurrenceOption('none')).toBe(true);
    expect(isRecurrenceOption('monthly')).toBe(false);
    expect(isRecurrenceOption(true)).toBe(false);
  });
});

describe('buildRecurringOccurrences', () => {
  const base = {
    startAt: NOW.toISOString(),
    endAt: '2026-12-26T13:30:00.000Z',
    horizonEnd: recurrenceHorizonEnd(NOW.toISOString(), NOW),
    notBefore: NOW,
  };

  it('каждый день = 365 вхождений за год, длительность сохраняется', () => {
    const occ = buildRecurringOccurrences({ ...base, rule: 'FREQ=DAILY' });
    expect(occ).toHaveLength(365);
    expect(occ[0].startIso).toBe('2026-12-27T12:00:00.000Z');
    expect(occ[0].endIso).toBe('2026-12-27T13:30:00.000Z');
    expect(occ[occ.length - 1].startIso).toBe('2027-12-26T12:00:00.000Z');
    expect(occ.every((o) => o.startAt.getTime() > NOW.getTime())).toBe(true);
  });

  it('раз в неделю = 52 вхождения', () => {
    const occ = buildRecurringOccurrences({ ...base, rule: 'FREQ=WEEKLY' });
    expect(occ).toHaveLength(52);
    expect(occ[0].startIso).toBe('2027-01-02T12:00:00.000Z');
    expect(occ[occ.length - 1].startIso).toBe('2027-12-25T12:00:00.000Z');
  });

  it('раз в две недели = 26 вхождений', () => {
    const occ = buildRecurringOccurrences({ ...base, rule: 'FREQ=WEEKLY;INTERVAL=2' });
    expect(occ).toHaveLength(26);
    expect(occ[0].startIso).toBe('2027-01-09T12:00:00.000Z');
    expect(occ[1].startAt.getTime() - occ[0].startAt.getTime()).toBe(14 * 24 * 60 * 60 * 1000);
  });

  it('пропускает вхождения не позже notBefore и уважает limit/лимит серии', () => {
    const occ = buildRecurringOccurrences({
      startAt: '2026-11-01T10:00:00.000Z',
      endAt: '2026-11-01T11:00:00.000Z',
      rule: 'FREQ=DAILY',
      horizonEnd: new Date('2027-12-31T00:00:00.000Z'),
      notBefore: NOW,
      limit: 3,
    });
    expect(occ).toHaveLength(3);
    expect(occ.every((o) => o.startAt.getTime() > NOW.getTime())).toBe(true);
    expect(MAX_RECURRENCE_OCCURRENCES).toBeGreaterThanOrEqual(365);
  });

  it('битая дата → пустой список', () => {
    expect(
      buildRecurringOccurrences({
        ...base,
        startAt: 'not-a-date',
        rule: 'FREQ=WEEKLY',
      }),
    ).toEqual([]);
  });

  it('buildWeeklyOccurrences — совместимая обёртка', () => {
    const occ = buildWeeklyOccurrences({
      startAt: base.startAt,
      endAt: base.endAt,
      horizonEnd: base.horizonEnd,
      notBefore: NOW,
    });
    expect(occ).toHaveLength(52);
  });
});

describe('isEventRecurring / occurrenceRemoteEventId', () => {
  it('событие регулярное по правилу или привязке к мастеру', () => {
    expect(isEventRecurring({})).toBe(false);
    expect(isEventRecurring({ recurrence_rule: 'FREQ=DAILY' })).toBe(true);
    expect(isEventRecurring({ recurrence_master_id: 'm1' })).toBe(true);
  });

  it('синтетический remote_event_id содержит master и время', () => {
    expect(occurrenceRemoteEventId('m1', '2027-01-02T12:00:00.000Z')).toBe(
      'rec:m1:2027-01-02T12:00:00.000Z',
    );
  });
});
