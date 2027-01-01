import { describe, expect, it } from 'vitest';
import { buildWorkerMetrics, type WorkerMetricsWorker } from '@/lib/workerMetrics';
import type { EvaluationConfig, SprintInfo, TaskEntity } from '@/types/flowboard';

const evaluation: Pick<EvaluationConfig, 'storyPointsEnabled'> = { storyPointsEnabled: true };

function worker(overrides: Partial<WorkerMetricsWorker> = {}): WorkerMetricsWorker {
  return {
    id: 'w-1',
    spPerDay: 2,
    reworkRate: 0.25,
    reworkCount: 2,
    completedTaskCount: 8,
    velocityWindowDays: 14,
    ...overrides,
  };
}

function sprint(overrides: Partial<SprintInfo> = {}): SprintInfo {
  return {
    id: 'sp-1',
    name: 'Sprint 1',
    topic: '',
    startDate: '2027-01-01',
    endDate: '2027-01-10',
    daysElapsed: 3,
    totalDays: 10,
    progress: 0,
    doneSP: 0,
    totalSP: 0,
    inProgress: 0,
    onReview: 0,
    isActive: true,
    ...overrides,
  } as SprintInfo;
}

function task(overrides: Partial<TaskEntity> = {}): TaskEntity {
  return {
    id: 't',
    column: 'in_progress',
    assigned_to: 'w-1',
    reviewer_id: null,
    sprint_id: 'sp-1',
    story_points: 2,
    is_inbox: false,
    ...overrides,
  } as TaskEntity;
}

describe('buildWorkerMetrics', () => {
  it('counts only non-done tasks of the active sprint assigned to the worker', () => {
    const tasks: TaskEntity[] = [
      task({ id: 't-in-progress', story_points: 3 }),
      task({ id: 't-backlog', column: 'backlog', story_points: 2 }),
      task({ id: 't-review', column: 'review', story_points: 5 }),
      task({ id: 't-done', column: 'done', story_points: 8 }),
      task({ id: 't-inbox', is_inbox: true, story_points: 4 }),
      task({ id: 't-other-sprint', sprint_id: 'sp-2', story_points: 7 }),
      task({ id: 't-other-worker', assigned_to: 'w-2', story_points: 6 }),
      task({ id: 't-no-sp', story_points: null }),
      task({ id: 't-negative-sp', story_points: -3 }),
    ];
    const res = buildWorkerMetrics({ worker: worker(), tasks, sprint: sprint(), evaluation });

    expect(res.hasActiveSprint).toBe(true);
    expect(res.daysLeft).toBe(7);
    expect(res.forecastSP).toBe(14);
    // t-in-progress, t-backlog, t-review, t-no-sp, t-negative-sp (SP=0)
    expect(res.assignedTaskCount).toBe(5);
    expect(res.assignedSP).toBe(10);
    expect(res.gap).toBe(-4);
    expect(res.velocity).toBe(2);
    expect(res.periodDays).toBe(14);
    expect(res.reworkCount).toBe(2);
    expect(res.reworkRate).toBe(0.25);
    expect(res.completedTaskCount).toBe(8);
  });

  it('returns zero sprint fields when there is no active sprint', () => {
    const res = buildWorkerMetrics({
      worker: worker(),
      tasks: [task()],
      sprint: sprint({ isActive: false }),
      evaluation,
    });
    expect(res.hasActiveSprint).toBe(false);
    expect(res.daysLeft).toBe(0);
    expect(res.forecastSP).toBe(0);
    expect(res.assignedSP).toBe(0);
    expect(res.assignedTaskCount).toBe(0);
    expect(res.gap).toBe(0);
    expect(res.velocity).toBe(2);
  });

  it('returns zero sprint fields when sprint is null or undefined', () => {
    for (const value of [null, undefined]) {
      const res = buildWorkerMetrics({ worker: worker(), tasks: [task()], sprint: value, evaluation });
      expect(res.hasActiveSprint).toBe(false);
      expect(res.assignedSP).toBe(0);
      expect(res.forecastSP).toBe(0);
      expect(res.gap).toBe(0);
    }
  });

  it('clamps daysLeft at zero and calculates gap for an overdue sprint', () => {
    const res = buildWorkerMetrics({
      worker: worker({ spPerDay: 1 }),
      tasks: [task({ story_points: 4 })],
      sprint: sprint({ totalDays: 5, daysElapsed: 8 }),
      evaluation,
    });
    expect(res.daysLeft).toBe(0);
    expect(res.forecastSP).toBe(0);
    expect(res.assignedSP).toBe(4);
    expect(res.gap).toBe(4);
  });

  it('returns zero story-point metrics when story points are disabled', () => {
    const res = buildWorkerMetrics({
      worker: worker(),
      tasks: [task()],
      sprint: sprint(),
      evaluation: { storyPointsEnabled: false },
    });
    expect(res.hasActiveSprint).toBe(true);
    expect(res.velocity).toBe(0);
    expect(res.forecastSP).toBe(0);
    expect(res.assignedSP).toBe(0);
    expect(res.assignedTaskCount).toBe(0);
    expect(res.gap).toBe(0);
    expect(res.reworkCount).toBe(2);
  });

  it('falls back to 14-day period and handles missing worker fields', () => {
    const res = buildWorkerMetrics({
      worker: { id: 'w-1' },
      tasks: [],
      sprint: null,
      evaluation,
    });
    expect(res.periodDays).toBe(14);
    expect(res.velocity).toBe(0);
    expect(res.reworkCount).toBe(0);
    expect(res.reworkRate).toBe(0);
    expect(res.completedTaskCount).toBe(0);
  });

  it('clamps a zero/negative velocityWindowDays to at least 1 day', () => {
    expect(buildWorkerMetrics({
      worker: worker({ velocityWindowDays: 0 }),
      tasks: [],
      sprint: null,
      evaluation,
    }).periodDays).toBe(1);
  });
});
