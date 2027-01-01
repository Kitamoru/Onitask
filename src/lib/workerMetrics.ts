/**
 * Чистый расчёт метрик участника-человека для WorkerSheet.
 *
 * Связь со спринтом (вариант A — остаток спринта):
 * - assignedSP = сумма SP незавершённых задач активного спринта, назначенных воркеру;
 * - daysLeft = max(0, totalDays - daysElapsed);
 * - forecastSP = sp_per_day * daysLeft;
 * - gap = assignedSP - forecastSP;
 * - без активного спринта блок «Прогноз / Назначено / Gap» не показывается.
 */

import type { EvaluationConfig, SprintInfo, TaskEntity } from '@/types/flowboard';

export interface WorkerMetricsWorker {
  id: string;
  spPerDay?: number;
  reworkRate?: number;
  reworkCount?: number;
  completedTaskCount?: number;
  velocityWindowDays?: number;
}

export interface WorkerMetricsInput {
  worker?: WorkerMetricsWorker | null;
  tasks: TaskEntity[];
  sprint?: SprintInfo | null;
  evaluation: Pick<EvaluationConfig, 'storyPointsEnabled'>;
}

export interface WorkerMetrics {
  velocity: number;
  periodDays: number;
  reworkCount: number;
  reworkRate: number;
  completedTaskCount: number;
  hasActiveSprint: boolean;
  daysLeft: number;
  forecastSP: number;
  assignedSP: number;
  assignedTaskCount: number;
  gap: number;
}

function finiteNonNegative(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function buildWorkerMetrics(input: WorkerMetricsInput): WorkerMetrics {
  const worker = input.worker;
  const periodDays =
    typeof worker?.velocityWindowDays === 'number' && Number.isFinite(worker.velocityWindowDays)
      ? Math.max(1, Math.round(worker.velocityWindowDays))
      : 14;
  const storyPointsEnabled = Boolean(input.evaluation.storyPointsEnabled);
  const velocity = storyPointsEnabled ? finiteNonNegative(worker?.spPerDay) : 0;
  const reworkCount = Math.floor(finiteNonNegative(worker?.reworkCount));
  const reworkRate = finiteNonNegative(worker?.reworkRate);
  const completedTaskCount = Math.floor(finiteNonNegative(worker?.completedTaskCount));

  const sprint = input.sprint;
  const hasActiveSprint = Boolean(sprint?.isActive);
  let daysLeft = 0;
  let forecastSP = 0;
  let assignedSP = 0;
  let assignedTaskCount = 0;
  let gap = 0;

  if (storyPointsEnabled && hasActiveSprint && sprint) {
    daysLeft = Math.max(0, finiteNonNegative(sprint.totalDays) - finiteNonNegative(sprint.daysElapsed));
    forecastSP = velocity * daysLeft;

    if (worker?.id) {
      const assignedTasks = input.tasks.filter(
        (task) =>
          task.sprint_id === sprint.id &&
          task.assigned_to === worker.id &&
          task.column !== 'done' &&
          !task.is_inbox,
      );
      assignedTaskCount = assignedTasks.length;
      assignedSP = assignedTasks.reduce((sum, task) => sum + finiteNonNegative(task.story_points), 0);
    }
    gap = assignedSP - forecastSP;
  }

  return {
    velocity,
    periodDays,
    reworkCount,
    reworkRate,
    completedTaskCount,
    hasActiveSprint,
    daysLeft,
    forecastSP,
    assignedSP,
    assignedTaskCount,
    gap,
  };
}
