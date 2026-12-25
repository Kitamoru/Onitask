/**
 * Sprint summary for BoardCard on /boards — shared by
 * /api/workspaces/my-data (full load) and /api/workspaces/board-counts.
 */

import { computeSprintDays } from './sprintDays';
export type BoardSprintSummary = {
  name: string;
  topic: string;
  daysElapsed: number;
  totalDays: number;
  status?: string;
  isActive?: boolean;
};

type SprintsRowMinimal = {
  workspace_id: string | null;
  name: string | null;
  goal: string | null;
  status: string | null;
  start_date: string | null;
  end_date: string | null;
};

/**
 * По каждому workspace — последний active/planning спринт
 * (строки уже отсортированы по created_at desc).
 */
export function buildSprintsByWorkspace(
  sprints: SprintsRowMinimal[],
): Record<string, BoardSprintSummary> {
  const byWs = new Map<string, SprintsRowMinimal>();

  for (const sp of sprints) {
    if (!sp.workspace_id) continue;
    if (!byWs.has(sp.workspace_id)) {
      byWs.set(sp.workspace_id, sp);
    }
  }

  const result: Record<string, BoardSprintSummary> = {};

  for (const [wsId, sp] of byWs) {
    const { daysElapsed, totalDays } = computeSprintDays(sp.start_date, sp.end_date);

    result[wsId] = {
      name: sp.name || '',
      topic: sp.goal || '',
      daysElapsed,
      totalDays,
      status: sp.status ?? undefined,
      isActive: sp.status === 'active',
    };
  }

  return result;
}
