import { describe, expect, it } from 'vitest';
import { computeSprintDays } from '../../src/lib/sprintDays';

describe('computeSprintDays', () => {
  it('18–30 декабря при сегодняшнем 25 декабря → 7/13, а не 0/7', () => {
    const { daysElapsed, totalDays } = computeSprintDays(
      '2026-12-18',
      '2026-12-30',
      new Date(2026, 11, 25, 12, 0, 0),
    );
    expect(totalDays).toBe(13);
    expect(daysElapsed).toBe(7);
  });

  it('в день старта прошло 0 дней, длительность считается включительно', () => {
    const { daysElapsed, totalDays } = computeSprintDays(
      '2026-12-18',
      '2026-12-30',
      new Date(2026, 11, 18, 9, 0, 0),
    );
    expect(daysElapsed).toBe(0);
    expect(totalDays).toBe(13);
  });

  it('после окончания спринта elapsed не превышает total', () => {
    const { daysElapsed, totalDays } = computeSprintDays(
      '2026-12-18',
      '2026-12-30',
      new Date(2027, 0, 5),
    );
    expect(daysElapsed).toBe(13);
    expect(totalDays).toBe(13);
  });

  it('до старта спринта daysElapsed = 0', () => {
    expect(
      computeSprintDays('2026-12-18', '2026-12-30', new Date(2026, 11, 10)),
    ).toEqual({ daysElapsed: 0, totalDays: 13 });
  });

  it('однодневный спринт → totalDays = 1', () => {
    expect(
      computeSprintDays('2026-12-25', '2026-12-25', new Date(2026, 11, 25)),
    ).toEqual({ daysElapsed: 0, totalDays: 1 });
  });

  it('без дат или с невалидной строкой → дефолт 0/7', () => {
    expect(computeSprintDays(null, '2026-12-30')).toEqual({ daysElapsed: 0, totalDays: 7 });
    expect(computeSprintDays('2026-12-18', null)).toEqual({ daysElapsed: 0, totalDays: 7 });
    expect(computeSprintDays('не дата', '2026-12-30')).toEqual({ daysElapsed: 0, totalDays: 7 });
  });

  it('принимает Date-объекты', () => {
    const start = new Date(2026, 11, 18);
    const end = new Date(2026, 11, 30);
    const { daysElapsed, totalDays } = computeSprintDays(
      start,
      end,
      new Date(2026, 11, 25),
    );
    expect(daysElapsed).toBe(7);
    expect(totalDays).toBe(13);
  });
});
