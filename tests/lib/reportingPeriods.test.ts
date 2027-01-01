import { describe, it, expect } from 'vitest';
import {
  PERIOD_TYPES,
  MAX_PERIOD_DAYS,
  parsePeriodInput,
  resolvePeriod,
  resolveComparisonPeriod,
  type SprintPeriodRow,
} from '../../src/lib/server/reporting/periods';

const NOW = new Date('2027-01-01T10:30:00.000Z'); // пятница
const DAY = 24 * 60 * 60 * 1000;

const SPRINTS: SprintPeriodRow[] = [
  {
    id: 'sp-active',
    name: 'Sprint Active',
    status: 'active',
    start_date: '2026-12-28',
    end_date: '2027-01-03',
    created_at: '2026-12-27T10:00:00.000Z',
  },
  {
    id: 'sp-prev',
    name: 'Sprint Prev',
    status: 'completed',
    start_date: '2026-12-14',
    end_date: '2026-12-27',
    created_at: '2026-12-13T10:00:00.000Z',
  },
  {
    id: 'sp-prev2',
    name: 'Sprint Prev 2',
    status: 'completed',
    start_date: '2026-12-01',
    end_date: '2026-12-13',
    created_at: '2026-11-30T10:00:00.000Z',
  },
];

describe('reporting periods', () => {
  it('keeps the documented period types list', () => {
    expect([...PERIOD_TYPES]).toEqual([
      'today',
      'last_7_days',
      'last_14_days',
      'last_30_days',
      'this_week',
      'last_week',
      'current_sprint',
      'last_completed_sprint',
      'custom',
    ]);
    expect(MAX_PERIOD_DAYS).toBe(366);
  });

  it('defaults to last_7_days with whole UTC days', () => {
    const res = resolvePeriod(undefined, NOW, SPRINTS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.period.type).toBe('last_7_days');
    expect(res.period.from).toBe('2026-12-26T00:00:00.000Z');
    expect(res.period.to).toBe('2027-01-02T00:00:00.000Z');
    expect(res.period.sprint_id).toBeNull();
  });

  it('resolves today, last N days, this_week and last_week in UTC', () => {
    const today = resolvePeriod({ type: 'today' }, NOW, SPRINTS);
    expect(today.ok && today.period).toMatchObject({
      from: '2027-01-01T00:00:00.000Z',
      to: '2027-01-02T00:00:00.000Z',
    });
    const d14 = resolvePeriod({ type: 'last_14_days' }, NOW, SPRINTS);
    expect(d14.ok && d14.period.from).toBe('2026-12-19T00:00:00.000Z');
    const d30 = resolvePeriod({ type: 'last_30_days' }, NOW, SPRINTS);
    expect(d30.ok && d30.period.from).toBe('2026-12-03T00:00:00.000Z');
    // 2027-01-01 — пятница; понедельник текущей недели — 28 декабря.
    const week = resolvePeriod({ type: 'this_week' }, NOW, SPRINTS);
    expect(week.ok && week.period).toMatchObject({
      from: '2026-12-28T00:00:00.000Z',
      to: '2027-01-04T00:00:00.000Z',
    });
    const lastWeek = resolvePeriod({ type: 'last_week' }, NOW, SPRINTS);
    expect(lastWeek.ok && lastWeek.period).toMatchObject({
      from: '2026-12-21T00:00:00.000Z',
      to: '2026-12-28T00:00:00.000Z',
    });
  });

  it('resolves custom periods: date-only to is inclusive via next day, datetime is exclusive', () => {
    const dateOnly = resolvePeriod(
      { type: 'custom', from: '2027-01-01', to: '2027-01-07' },
      NOW,
      SPRINTS,
    );
    expect(dateOnly.ok && dateOnly.period).toMatchObject({
      from: '2027-01-01T00:00:00.000Z',
      to: '2027-01-08T00:00:00.000Z',
    });
    const datetime = resolvePeriod(
      { type: 'custom', from: '2027-01-01T12:00:00Z', to: '2027-01-02T12:00:00Z' },
      NOW,
      SPRINTS,
    );
    expect(datetime.ok && datetime.period).toMatchObject({
      from: '2027-01-01T12:00:00.000Z',
      to: '2027-01-02T12:00:00.000Z',
    });
  });

  it('rejects invalid custom periods and too long ranges', () => {
    expect(resolvePeriod({ type: 'custom', from: '2027-01-05', to: '2027-01-01' }, NOW, SPRINTS).ok).toBe(false);
    expect(resolvePeriod({ type: 'custom', from: 'not-a-date', to: '2027-01-01' }, NOW, SPRINTS).ok).toBe(false);
    const tooLong = resolvePeriod(
      { type: 'custom', from: '2025-01-01', to: '2027-01-01' },
      NOW,
      SPRINTS,
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toContain('366');
  });

  it('resolves sprint periods and fails closed without sprints', () => {
    const active = resolvePeriod({ type: 'current_sprint' }, NOW, SPRINTS);
    expect(active.ok).toBe(true);
    if (active.ok) {
      expect(active.period.from).toBe('2026-12-28T00:00:00.000Z');
      expect(active.period.to).toBe('2027-01-04T00:00:00.000Z');
      expect(active.period.sprint_id).toBe('sp-active');
      expect(active.period.label).toContain('Sprint Active');
    }
    const completed = resolvePeriod({ type: 'last_completed_sprint' }, NOW, SPRINTS);
    expect(completed.ok).toBe(true);
    if (completed.ok) {
      expect(completed.period.sprint_id).toBe('sp-prev');
      expect(completed.period.from).toBe('2026-12-14T00:00:00.000Z');
      expect(completed.period.to).toBe('2026-12-28T00:00:00.000Z');
    }
    expect(resolvePeriod({ type: 'current_sprint' }, NOW, []).ok).toBe(false);
    expect(resolvePeriod({ type: 'last_completed_sprint' }, NOW, []).ok).toBe(false);
  });

  it('resolves previous_period as shifted window and previous_sprint as earlier completed sprint', () => {
    const active = resolvePeriod({ type: 'current_sprint' }, NOW, SPRINTS);
    expect(active.ok).toBe(true);
    if (active.ok) {
      const prevSprint = resolveComparisonPeriod('previous_sprint', active.period, SPRINTS);
      expect(prevSprint).not.toBeNull();
      expect(prevSprint?.sprint_id).toBe('sp-prev');
      expect(prevSprint?.from).toBe('2026-12-14T00:00:00.000Z');
      expect(prevSprint?.to).toBe('2026-12-28T00:00:00.000Z');

      const prevPeriod = resolveComparisonPeriod('previous_period', active.period, SPRINTS);
      expect(prevPeriod?.from).toBe('2026-12-21T00:00:00.000Z');
      expect(prevPeriod?.to).toBe('2026-12-28T00:00:00.000Z');
      expect(prevPeriod?.sprint_id).toBeNull();
    }
    const week = resolvePeriod({ type: 'last_7_days' }, NOW, SPRINTS);
    expect(week.ok && week.period).toBeTruthy();
    if (week.ok) {
      expect(resolveComparisonPeriod('previous_sprint', week.period, SPRINTS)).toBeNull();
      const shifted = resolveComparisonPeriod('previous_period', week.period, SPRINTS);
      expect(shifted?.from).toBe('2026-12-19T00:00:00.000Z');
      expect(shifted?.to).toBe('2026-12-26T00:00:00.000Z');
    }
  });

  it('validates period input strictly', () => {
    expect(parsePeriodInput(undefined)).toEqual({ ok: true });
    expect(parsePeriodInput({ type: 'last_7_days' })).toEqual({
      ok: true,
      period: { type: 'last_7_days', from: undefined, to: undefined },
    });
    expect(parsePeriodInput({ type: 'nope' }).ok).toBe(false);
    expect(parsePeriodInput({ type: 'custom', from: '2027-01-01' }).ok).toBe(false);
    expect(parsePeriodInput({ type: 'last_7_days', from: '2027-01-01' }).ok).toBe(false);
    expect(parsePeriodInput({ type: 'custom', from: '2027-01-01', to: '2027-01-02', extra: 1 }).ok).toBe(false);
    expect(parsePeriodInput('last_7_days').ok).toBe(false);
  });
});
