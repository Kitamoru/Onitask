import { describe, expect, it } from 'vitest';
import { shouldConfirmAssignment } from '@/components/flowboard/WorkerSelectSheet';
import type { WorkerCardData } from '@/types/flowboard';

function worker(overrides: Partial<WorkerCardData>): WorkerCardData {
  return {
    id: 'w-1',
    displayName: 'Vadim',
    cognitiveWeight: 3,
    spPerDay: 0,
    trendUp: false,
    activeDays: 14,
    roleLabel: 'Разработчик',
    tasks: [],
    type: 'human',
    ...overrides,
  };
}

describe('shouldConfirmAssignment (pre-flight A-11 на F-01)', () => {
  it('требует подтверждения для перегруженного участника', () => {
    expect(shouldConfirmAssignment(worker({ overloaded: true }))).toBe(true);
  });

  it('не требует подтверждения, если участник не перегружен', () => {
    expect(shouldConfirmAssignment(worker({ overloaded: false }))).toBe(false);
    expect(shouldConfirmAssignment(worker({}))).toBe(false);
  });

  it('уважает выключенный preflight', () => {
    expect(shouldConfirmAssignment(worker({ overloaded: true }), false)).toBe(false);
  });
});
