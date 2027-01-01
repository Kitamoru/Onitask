import { describe, expect, it } from 'vitest';
import { pickPrimarySprint } from '@/lib/sprintSelection';

interface S {
  id: string;
  status: string;
  created_at: string;
}

function sprint(id: string, status: string, created_at: string = '2027-01-01T00:00:00Z'): S {
  return { id, status, created_at };
}

describe('pickPrimarySprint', () => {
  it('prefers active over a newer planning sprint', () => {
    const active = sprint('active', 'active', '2026-12-01T00:00:00Z');
    const planning = sprint('planning', 'planning', '2027-01-02T00:00:00Z');
    expect(pickPrimarySprint([planning, active])?.id).toBe('active');
  });

  it('picks the newest active sprint when there are several', () => {
    const older = sprint('a-old', 'active', '2026-12-01T00:00:00Z');
    const newer = sprint('a-new', 'active', '2026-12-20T00:00:00Z');
    expect(pickPrimarySprint([older, newer])?.id).toBe('a-new');
  });

  it('falls back to the newest planning sprint when there is no active one', () => {
    const older = sprint('p-old', 'planning', '2026-12-01T00:00:00Z');
    const newer = sprint('p-new', 'planning', '2027-01-02T00:00:00Z');
    expect(pickPrimarySprint([older, newer])?.id).toBe('p-new');
  });

  it('ignores completed sprints and returns null when nothing suitable exists', () => {
    expect(pickPrimarySprint([sprint('done', 'completed')])).toBeNull();
    expect(pickPrimarySprint([])).toBeNull();
    expect(pickPrimarySprint(null)).toBeNull();
    expect(pickPrimarySprint(undefined)).toBeNull();
  });

  it('does not mutate the input and tolerates missing/invalid dates', () => {
    const list = [
      { id: 'bad', status: 'active', created_at: 'not-a-date' },
      { id: 'good', status: 'active', created_at: '2027-01-03T00:00:00Z' },
    ];
    const copy = [...list];
    expect(pickPrimarySprint(list)?.id).toBe('good');
    expect(list).toEqual(copy);
  });
});
