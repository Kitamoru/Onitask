import { describe, it, expect } from 'vitest';
import {
  SCHEDULE_FREQUENCIES,
  computeNextRunAt,
  isValidTimeZone,
  parseTimeOfDay,
  validateScheduleTiming,
  type ScheduleTiming,
} from '../../src/lib/server/reporting/schedule';

const timing = (overrides: Partial<ScheduleTiming> = {}): ScheduleTiming => ({
  frequency: 'daily',
  day_of_week: null,
  day_of_month: null,
  time_of_day: '09:00',
  timezone: 'UTC',
  ...overrides,
});

describe('report schedules: validation', () => {
  it('accepts daily, weekly and monthly timings with defaults', () => {
    expect([...SCHEDULE_FREQUENCIES]).toEqual(['daily', 'weekly', 'monthly']);
    expect(validateScheduleTiming({ frequency: 'daily', time_of_day: '09:30' })).toEqual({
      ok: true,
      timing: { frequency: 'daily', day_of_week: null, day_of_month: null, time_of_day: '09:30', timezone: 'UTC' },
    });
    expect(
      validateScheduleTiming({ frequency: 'weekly', day_of_week: 1, time_of_day: '08:00', timezone: 'Europe/Moscow' }),
    ).toEqual({
      ok: true,
      timing: {
        frequency: 'weekly',
        day_of_week: 1,
        day_of_month: null,
        time_of_day: '08:00',
        timezone: 'Europe/Moscow',
      },
    });
    expect(validateScheduleTiming({ frequency: 'monthly', day_of_month: 31, time_of_day: '23:59' }).ok).toBe(true);
  });

  it('rejects invalid frequency, time, timezone and day fields', () => {
    expect(validateScheduleTiming({ frequency: 'hourly', time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'daily', time_of_day: '24:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'daily', time_of_day: '9:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'daily', time_of_day: '09:00', timezone: 'Mars/Base' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'weekly', time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'weekly', day_of_week: 0, time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'weekly', day_of_week: 8, time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'weekly', day_of_week: 1, day_of_month: 5, time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'monthly', time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'monthly', day_of_month: 32, time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'monthly', day_of_month: 5, day_of_week: 1, time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'daily', day_of_week: 1, time_of_day: '09:00' }).ok).toBe(false);
    expect(validateScheduleTiming({ frequency: 'daily', day_of_month: 1, time_of_day: '09:00' }).ok).toBe(false);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Not/AZone')).toBe(false);
    expect(parseTimeOfDay('07:05')).toEqual({ hour: 7, minute: 5, text: '07:05' });
    expect(parseTimeOfDay('7:05')).toBeNull();
  });
});

describe('report schedules: next_run_at (UTC delivery time)', () => {
  it('daily: same day if time is ahead, otherwise next day; strictly after from', () => {
    expect(computeNextRunAt(timing(), new Date('2027-01-15T08:00:00.000Z'))).toBe('2027-01-15T09:00:00.000Z');
    expect(computeNextRunAt(timing(), new Date('2027-01-15T10:00:00.000Z'))).toBe('2027-01-16T09:00:00.000Z');
    expect(computeNextRunAt(timing(), new Date('2027-01-15T09:00:00.000Z'))).toBe('2027-01-16T09:00:00.000Z');
  });

  it('daily in a non-UTC timezone: Moscow (+3)', () => {
    const msk = timing({ timezone: 'Europe/Moscow' });
    // 05:00Z = 08:00 MSK → 09:00 MSK today = 06:00Z
    expect(computeNextRunAt(msk, new Date('2027-01-15T05:00:00.000Z'))).toBe('2027-01-15T06:00:00.000Z');
    // 07:00Z = 10:00 MSK → tomorrow 09:00 MSK = 06:00Z next day
    expect(computeNextRunAt(msk, new Date('2027-01-15T07:00:00.000Z'))).toBe('2027-01-16T06:00:00.000Z');
  });

  it('daily across DST transition keeps local 09:00 (Europe/Berlin)', () => {
    const berlin = timing({ timezone: 'Europe/Berlin' });
    // 27 Mar 2027 CET (UTC+1); DST starts 28 Mar 02:00 → CEST (UTC+2)
    expect(computeNextRunAt(berlin, new Date('2027-03-27T10:00:00.000Z'))).toBe('2027-03-28T07:00:00.000Z');
    expect(computeNextRunAt(berlin, new Date('2027-03-28T06:00:00.000Z'))).toBe('2027-03-28T07:00:00.000Z');
    // After DST ended (31 Oct 2027) → back to CET (UTC+1)
    expect(computeNextRunAt(berlin, new Date('2027-10-30T10:00:00.000Z'))).toBe('2027-10-31T08:00:00.000Z');
  });

  it('weekly: ISO weekday (1=Mon..7=Sun) and next week rollover', () => {
    // 2027-01-15 — пятница
    const monday = timing({ frequency: 'weekly', day_of_week: 1 });
    expect(computeNextRunAt(monday, new Date('2027-01-15T10:00:00.000Z'))).toBe('2027-01-18T09:00:00.000Z');
    const friday = timing({ frequency: 'weekly', day_of_week: 5 });
    expect(computeNextRunAt(friday, new Date('2027-01-15T08:00:00.000Z'))).toBe('2027-01-15T09:00:00.000Z');
    expect(computeNextRunAt(friday, new Date('2027-01-15T10:00:00.000Z'))).toBe('2027-01-22T09:00:00.000Z');
    const sunday = timing({ frequency: 'weekly', day_of_week: 7 });
    expect(computeNextRunAt(sunday, new Date('2027-01-15T10:00:00.000Z'))).toBe('2027-01-17T09:00:00.000Z');
  });

  it('monthly: clamps day_of_month to month end and rolls over year', () => {
    const day31 = timing({ frequency: 'monthly', day_of_month: 31 });
    expect(computeNextRunAt(day31, new Date('2027-01-15T00:00:00.000Z'))).toBe('2027-01-31T09:00:00.000Z');
    expect(computeNextRunAt(day31, new Date('2027-02-01T00:00:00.000Z'))).toBe('2027-02-28T09:00:00.000Z');
    expect(computeNextRunAt(day31, new Date('2027-01-31T10:00:00.000Z'))).toBe('2027-02-28T09:00:00.000Z');
    expect(computeNextRunAt(day31, new Date('2027-12-31T10:00:00.000Z'))).toBe('2028-01-31T09:00:00.000Z');
    const day15 = timing({ frequency: 'monthly', day_of_month: 15 });
    expect(computeNextRunAt(day15, new Date('2027-01-15T08:00:00.000Z'))).toBe('2027-01-15T09:00:00.000Z');
    expect(computeNextRunAt(day15, new Date('2027-01-15T10:00:00.000Z'))).toBe('2027-02-15T09:00:00.000Z');
  });
});
