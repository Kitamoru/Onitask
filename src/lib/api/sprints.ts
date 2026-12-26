/**
 * Sprints API client — список спринтов доски и завершение спринта (US-06).
 */
import { getCurrentInitData } from '@/lib/telegramInitData';

export interface SprintListItem {
  id: string;
  name: string;
  status: string;
  start_date: string;
  end_date: string;
  goal?: string | null;
}

export interface SprintCompleteResolution {
  task_id: string;
  action: 'next_sprint' | 'backlog' | 'delete';
  target_sprint_id?: string;
}

export interface CompleteSprintPayload {
  resolutions: SprintCompleteResolution[];
  next_sprint?: {
    name: string;
    start_date: string;
    end_date: string;
    goal?: string;
  };
}

export interface CompleteSprintResult {
  sprint_id: string;
  next_sprint_id: string | null;
  moved: number;
  backlogged: number;
  deleted: number;
}

export async function listWorkspaceSprints(
  workspaceId?: string,
): Promise<{ sprints: SprintListItem[]; error: string | null }> {
  try {
    const initData = getCurrentInitData();
    if (!initData) return { sprints: [], error: 'Не авторизован' };

    const qs = workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : '';
    const res = await fetch(`/api/sprints${qs}`, {
      headers: { 'x-init-data': initData },
    });
    const json = (await res.json().catch(() => ({}))) as {
      sprints?: SprintListItem[];
      error?: string;
    };
    if (!res.ok) {
      return { sprints: [], error: json.error || 'Не удалось загрузить спринты' };
    }
    return { sprints: Array.isArray(json.sprints) ? json.sprints : [], error: null };
  } catch (err) {
    return {
      sprints: [],
      error: err instanceof Error ? err.message : 'Ошибка сети',
    };
  }
}

export async function completeSprint(
  sprintId: string,
  payload: CompleteSprintPayload,
): Promise<{ result: CompleteSprintResult | null; error: string | null }> {
  try {
    const initData = getCurrentInitData();
    if (!initData) return { result: null, error: 'Не авторизован' };

    const res = await fetch(`/api/sprints/${sprintId}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-init-data': initData,
      },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => ({}))) as {
      result?: CompleteSprintResult;
      error?: string;
    };
    if (!res.ok) {
      return { result: null, error: json.error || 'Не удалось завершить спринт' };
    }
    return { result: json.result ?? null, error: null };
  } catch (err) {
    return {
      result: null,
      error: err instanceof Error ? err.message : 'Ошибка сети',
    };
  }
}
