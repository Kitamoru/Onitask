/**
 * Выбор основного спринта для метрик.
 *
 * В БД одновременно могут существовать активный спринт и более новый
 * планируемый. Для метрик воркера/доски приоритет у активного; если активного
 * нет — берём самый свежий планируемый.
 */

export interface SprintCandidate {
  id: string;
  status?: string | null;
  created_at?: string | Date | null;
}

function timestamp(value: string | Date | null | undefined): number {
  if (!value) return 0;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function pickPrimarySprint<T extends SprintCandidate>(
  sprints: readonly T[] | null | undefined,
): T | null {
  if (!sprints || sprints.length === 0) return null;
  const active = sprints.filter((sprint) => sprint.status === 'active');
  const planning = sprints.filter((sprint) => sprint.status === 'planning');
  const pool = active.length > 0 ? active : planning;
  if (pool.length === 0) return null;
  let best = pool[0];
  for (let i = 1; i < pool.length; i += 1) {
    if (timestamp(pool[i].created_at) > timestamp(best.created_at)) {
      best = pool[i];
    }
  }
  return best;
}
