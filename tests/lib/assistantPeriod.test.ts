import { describe, it, expect } from 'vitest';
import { resolveAssistantTaskPeriod } from '../../src/lib/server/assistant/period';

describe('assistant task period', () => {
  const now = new Date('2026-12-31T12:24:54.000Z'); // 15:24 МСК, четверг

  it('computes today/this_week/last_7_days in Europe/Moscow', () => {
    const today = resolveAssistantTaskPeriod({ period: 'today', now });
    expect(today.ok).toBe(true);
    if (today.ok) {
      expect(today.bounds.since).toBe('2026-12-30T21:00:00.000Z');
      expect(today.bounds.until).toBe('2026-12-31T12:24:54.000Z');
      expect(today.bounds.period).toBe('today');
    }

    const week = resolveAssistantTaskPeriod({ period: 'this_week', now });
    expect(week.ok).toBe(true);
    if (week.ok) {
      expect(week.bounds.since).toBe('2026-12-27T21:00:00.000Z'); // пн 28.12 00:00 МСК
      expect(week.bounds.until).toBe('2026-12-31T12:24:54.000Z');
    }

    const last7 = resolveAssistantTaskPeriod({ period: 'last_7_days', now });
    expect(last7.ok).toBe(true);
    if (last7.ok) {
      expect(last7.bounds.since).toBe('2026-12-24T12:24:54.000Z');
      expect(last7.bounds.until).toBe('2026-12-31T12:24:54.000Z');
    }
  });

  it('handles explicit since/until and validates them', () => {
    const explicit = resolveAssistantTaskPeriod({
      since: '2026-12-28T00:00:00+03:00',
      until: '2026-12-31T23:59:59+03:00',
      now,
    });
    expect(explicit.ok).toBe(true);
    if (explicit.ok) {
      expect(explicit.bounds).toEqual({
        period: null,
        since: '2026-12-27T21:00:00.000Z',
        until: '2026-12-31T20:59:59.000Z',
      });
    }
    expect(resolveAssistantTaskPeriod({ since: 'not-a-date' }).ok).toBe(false);
    expect(resolveAssistantTaskPeriod({ since: '2026-12-31T00:00:00Z', until: '2026-12-01T00:00:00Z' }).ok).toBe(false);
    expect(resolveAssistantTaskPeriod({ period: 'this_week', since: '2026-12-01' }).ok).toBe(false);
    expect(resolveAssistantTaskPeriod({ period: 'month' }).ok).toBe(false);
    const empty = resolveAssistantTaskPeriod({});
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.bounds).toEqual({ period: null, since: null, until: null });
  });
});
