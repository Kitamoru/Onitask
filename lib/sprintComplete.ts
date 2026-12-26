/**
 * sprintComplete — разбор и валидация тела POST /api/sprints/[id]/complete.
 *
 * Чистый модуль (без БД): роут валидирует вход до RPC complete_sprint,
 * тесты проверяют контракт без поднятия Next.js.
 */

export type SprintResolutionAction = 'next_sprint' | 'backlog' | 'delete';

export interface SprintResolution {
  task_id: string;
  action: SprintResolutionAction;
  target_sprint_id?: string;
}

export interface NewSprintInput {
  name: string;
  start_date: string;
  end_date: string;
  goal?: string | null;
}

export type ParsedCompleteSprint = {
  ok: true;
  resolutions: SprintResolution[];
  nextSprint: NewSprintInput | null;
};

export type CompleteSprintParseResult =
  | ParsedCompleteSprint
  | { ok: false; error: string };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ACTIONS: SprintResolutionAction[] = ['next_sprint', 'backlog', 'delete'];

export function canManageSprints(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function parseCompleteSprintBody(body: unknown): CompleteSprintParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Некорректное тело запроса' };
  }
  const raw = body as Record<string, unknown>;
  if (!Array.isArray(raw.resolutions)) {
    return { ok: false, error: 'Поле "resolutions" должно быть массивом' };
  }

  const resolutions: SprintResolution[] = [];
  const seen = new Set<string>();

  for (const item of raw.resolutions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'Некорректное решение по задаче' };
    }
    const row = item as Record<string, unknown>;
    const taskId = typeof row.task_id === 'string' ? row.task_id.trim().toLowerCase() : '';
    if (!UUID_RE.test(taskId)) {
      return { ok: false, error: 'Некорректный ID задачи в решении' };
    }
    if (seen.has(taskId)) {
      return { ok: false, error: 'Дубль решения по одной задаче' };
    }
    seen.add(taskId);

    const action = row.action as SprintResolutionAction;
    if (!ACTIONS.includes(action)) {
      return { ok: false, error: 'Недопустимое действие для задачи' };
    }

    const resolution: SprintResolution = { task_id: taskId, action };
    if (action === 'next_sprint') {
      const target = row.target_sprint_id;
      if (target !== undefined && target !== null && target !== '') {
        if (typeof target !== 'string' || !UUID_RE.test(target.trim())) {
          return { ok: false, error: 'Некорректный ID следующего спринта' };
        }
        resolution.target_sprint_id = target.trim().toLowerCase();
      }
    }
    resolutions.push(resolution);
  }

  let nextSprint: NewSprintInput | null = null;
  const rawNext = raw.next_sprint;
  if (rawNext !== undefined && rawNext !== null) {
    if (typeof rawNext !== 'object' || Array.isArray(rawNext)) {
      return { ok: false, error: 'Некорректные данные следующего спринта' };
    }
    const n = rawNext as Record<string, unknown>;
    const name = typeof n.name === 'string' ? n.name.trim() : '';
    const start = typeof n.start_date === 'string' ? n.start_date.trim() : '';
    const end = typeof n.end_date === 'string' ? n.end_date.trim() : '';
    const goal = typeof n.goal === 'string' ? n.goal.trim() : '';
    if (!name) return { ok: false, error: 'Укажите название следующего спринта' };
    if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
      return { ok: false, error: 'Некорректные даты следующего спринта' };
    }
    if (start > end) {
      return { ok: false, error: 'Дата начала следующего спринта позже даты окончания' };
    }
    nextSprint = {
      name,
      start_date: start,
      end_date: end,
      ...(goal ? { goal } : {}),
    };
  }

  const needsNewSprint = resolutions.some(
    (r) => r.action === 'next_sprint' && !r.target_sprint_id,
  );
  if (needsNewSprint && !nextSprint) {
    return { ok: false, error: 'Не передан следующий спринт для переноса задач' };
  }
  if (!needsNewSprint && nextSprint) {
    return { ok: false, error: 'Следующий спринт передан, но ни одна задача в него не переносится' };
  }

  return { ok: true, resolutions, nextSprint };
}
