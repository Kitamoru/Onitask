/**
 * Сборка очереди «Требует внимания» (ONIT-82).
 *
 * Чистый модуль: роут только читает источники и передаёт строки сюда. Свои
 * счётчики на клиенте не считаются — здесь же считаются группы и пагинация.
 *
 * Источники (ADR-2026-12-11 · RISK-00):
 *   review    ← задачи в колонке review (per-task; review_backlog — агрегат)
 *   decision  ← pending_escalations
 *   unblocked ← orphan_blockers
 *   failed    ← agent_runs.status = 'failed'
 *   overload  ← overloaded_workers
 *   waiting_agent ← waiting_agent_tasks (ONIT-92), не моложе 15 минут
 *   question — источника пока нет (ONIT-108), вид остаётся в справочнике.
 */

export const ATTENTION_KINDS = [
  'question',
  'decision',
  'failed',
  'unblocked',
  'review',
  'overload',
  'waiting_agent',
] as const;

export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export type AttentionWaitingFor = 'agent' | 'human';

export type AttentionFilter = 'all' | 'agents' | 'humans';

export interface AttentionItem {
  /** Стабильный ключ пункта: `${kind}:${ref_id}` */
  id: string;
  kind: AttentionKind;
  ref_id: string;
  task_id: string | null;
  workspace_id: string;
  title: string;
  meta: string | null;
  waiting_for: AttentionWaitingFor;
  age_hours: number | null;
  actions: string[];
}

export interface AttentionReviewRow {
  id: string;
  title: string;
  workspace_id: string;
  reviewer_id: string | null;
  moved_to_column_at: string | null;
}

export interface AttentionEscalationRow {
  id: string;
  title: string;
  workspace_id: string;
  escalation_reason: string | null;
  moved_to_column_at: string | null;
}

export interface AttentionOrphanRow {
  id: string;
  title: string;
  workspace_id: string;
  assigned_to: string | null;
  moved_to_column_at: string | null;
}

export interface AttentionFailedRunRow {
  id: string;
  task_id: string | null;
  workspace_id: string;
  error_code: string | null;
  error_text: string | null;
  finished_at: string | null;
}

export interface AttentionOverloadRow {
  id: string;
  display_name: string | null;
  workspace_id: string;
  total_load: number | string | null;
  threshold: number | string | null;
}

/** Строка вьюхи waiting_agent_tasks (ONIT-92). */
export interface AttentionWaitingAgentRow {
  task_id: string;
  workspace_id: string;
  title: string;
  agent_name: string | null;
  waiting_since: string;
  connector_paused: boolean | null;
}

/**
 * Порог пункта «Ждёт агента»: задача, ждущая меньше, — это нормальная пауза
 * между постановкой и тем, как pull-агент заберёт её; в очередь она не попадает.
 */
export const WAITING_AGENT_MIN_MINUTES = 15;

export interface AttentionWorkerRow {
  id: string;
  workspace_id: string;
  type: string | null;
  display_name: string | null;
}

export interface AttentionStateRow {
  workspace_id: string;
  item_kind: string;
  item_ref: string;
  processed_at: string | null;
  snoozed_until: string | null;
}

export interface BuildAttentionQueueInput {
  now?: Date;
  reviewRows: AttentionReviewRow[];
  escalationRows: AttentionEscalationRow[];
  orphanRows: AttentionOrphanRow[];
  failedRunRows: AttentionFailedRunRow[];
  overloadRows: AttentionOverloadRow[];
  workerRows: AttentionWorkerRow[];
  stateRows: AttentionStateRow[];
  /** ONIT-92: задачи, ждущие pull-агента (вьюха waiting_agent_tasks). */
  waitingAgentRows?: AttentionWaitingAgentRow[];
  /** task_id → title для прогонов агента (в agent_runs названия задачи нет) */
  taskTitles?: Record<string, string>;
}

export interface AttentionCounters {
  all: number;
  agents: number;
  humans: number;
  byKind: Record<AttentionKind, number>;
}

export interface AttentionPage {
  items: AttentionItem[];
  counters: AttentionCounters;
  total: number;
  next_cursor: string | null;
}

const ACTIONS_BY_KIND: Record<AttentionKind, string[]> = {
  question: ['answer'],
  decision: ['answer', 'handoff'],
  failed: ['retry', 'open'],
  unblocked: ['return_to_work'],
  review: ['review'],
  overload: ['reassign'],
  waiting_agent: ['notify'],
};

function hoursSince(value: string | null | undefined, now: Date): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.round(((now.getTime() - parsed) / 3_600_000) * 10) / 10);
}

function numberValue(value: number | string | null | undefined): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Минуты с момента value. Сырые минуты, без округления hoursSince. */
function minutesSince(value: string | null | undefined, now: Date): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, (now.getTime() - parsed) / 60_000);
}

function stateKey(workspaceId: string, kind: string, refId: string): string {
  return `${workspaceId}:${kind}:${refId}`;
}

/** Собирает пункты из источников, отбрасывая обработанные и отложенные. */
export function buildAttentionQueue(input: BuildAttentionQueueInput): AttentionItem[] {
  const now = input.now ?? new Date();
  const workerTypeById = new Map(input.workerRows.map((worker) => [worker.id, worker.type]));
  const closed = new Set<string>();
  for (const row of input.stateRows) {
    if (row.processed_at) closed.add(stateKey(row.workspace_id, row.item_kind, row.item_ref));
    if (row.snoozed_until && new Date(row.snoozed_until).getTime() > now.getTime()) {
      closed.add(stateKey(row.workspace_id, row.item_kind, row.item_ref));
    }
  }

  const items: AttentionItem[] = [];
  const push = (item: AttentionItem) => {
    if (closed.has(stateKey(item.workspace_id, item.kind, item.ref_id))) return;
    items.push(item);
  };

  for (const row of input.reviewRows) {
    push({
      id: `review:${row.id}`,
      kind: 'review',
      ref_id: row.id,
      task_id: row.id,
      workspace_id: row.workspace_id,
      title: row.title,
      meta: null,
      waiting_for: 'human',
      age_hours: hoursSince(row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND.review,
    });
  }

  for (const row of input.escalationRows) {
    push({
      id: `decision:${row.id}`,
      kind: 'decision',
      ref_id: row.id,
      task_id: row.id,
      workspace_id: row.workspace_id,
      title: row.title,
      meta: row.escalation_reason,
      waiting_for: 'human',
      age_hours: hoursSince(row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND.decision,
    });
  }

  for (const row of input.orphanRows) {
    push({
      id: `unblocked:${row.id}`,
      kind: 'unblocked',
      ref_id: row.id,
      task_id: row.id,
      workspace_id: row.workspace_id,
      title: row.title,
      meta: null,
      // Ждёт тот, на ком висит задача: агент сам вернуть её в работу не может.
      waiting_for: row.assigned_to && workerTypeById.get(row.assigned_to) === 'agent' ? 'agent' : 'human',
      age_hours: hoursSince(row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND.unblocked,
    });
  }

  for (const row of input.failedRunRows) {
    const title = row.task_id ? (input.taskTitles?.[row.task_id] ?? 'Задача агента') : 'Запуск агента';
    push({
      id: `failed:${row.id}`,
      kind: 'failed',
      ref_id: row.id,
      task_id: row.task_id,
      workspace_id: row.workspace_id,
      title,
      meta: row.error_text ?? row.error_code,
      waiting_for: 'human',
      age_hours: hoursSince(row.finished_at, now),
      actions: ACTIONS_BY_KIND.failed,
    });
  }

  for (const row of input.overloadRows) {
    push({
      id: `overload:${row.id}`,
      kind: 'overload',
      ref_id: row.id,
      task_id: null,
      workspace_id: row.workspace_id,
      title: row.display_name ?? 'Участник',
      meta: `${numberValue(row.total_load)} / ${numberValue(row.threshold)}`,
      waiting_for: 'human',
      age_hours: null,
      actions: ACTIONS_BY_KIND.overload,
    });
  }

  // ONIT-92: задача ждёт pull-агента. В очередь попадает только после порога —
  // до него это обычная пауза между постановкой и подхватом.
  for (const row of input.waitingAgentRows ?? []) {
    const minutes = minutesSince(row.waiting_since, now);
    if (minutes === null || minutes < WAITING_AGENT_MIN_MINUTES) continue;
    const agent = row.agent_name ?? 'Агент';
    push({
      id: `waiting_agent:${row.task_id}`,
      kind: 'waiting_agent',
      ref_id: row.task_id,
      task_id: row.task_id,
      workspace_id: row.workspace_id,
      title: row.title,
      meta: row.connector_paused
        ? `${agent} · коннектор на паузе`
        : `${agent} · нет активного коннектора`,
      waiting_for: 'agent',
      age_hours: hoursSince(row.waiting_since, now),
      actions: ACTIONS_BY_KIND.waiting_agent,
    });
  }

  // Перегрузка наверху, дальше по возрасту (старые первыми), затем по id —
  // порядок детерминирован, иначе курсор «съезжает» между запросами.
  return items.sort((a, b) => {
    const rankA = a.kind === 'overload' ? 0 : 1;
    const rankB = b.kind === 'overload' ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    const ageA = a.age_hours ?? -1;
    const ageB = b.age_hours ?? -1;
    if (ageA !== ageB) return ageB - ageA;
    return a.id.localeCompare(b.id);
  });
}

function emptyCounters(): AttentionCounters {
  return {
    all: 0,
    agents: 0,
    humans: 0,
    byKind: Object.fromEntries(ATTENTION_KINDS.map((kind) => [kind, 0])) as Record<AttentionKind, number>,
  };
}

export function countAttentionItems(items: AttentionItem[]): AttentionCounters {
  const counters = emptyCounters();
  for (const item of items) {
    counters.all += 1;
    if (item.waiting_for === 'agent') counters.agents += 1;
    else counters.humans += 1;
    counters.byKind[item.kind] += 1;
  }
  return counters;
}

/**
 * Фильтр + страница. Счётчики считаются по отфильтрованному набору до нарезки:
 * «Показать ещё N» и вкладки смотрят на одно и то же число.
 *
 * Курсор — смещение в отсортированном наборе. Очередь собирается в памяти из
 * вьюх, поэтому keyset по (возраст, id) не даёт выигрыша и только усложнил бы
 * сравнение между запросами.
 */
export function paginateAttentionQueue(
  items: AttentionItem[],
  options: { filter?: AttentionFilter; limit?: number; cursor?: string | null } = {},
): AttentionPage {
  const filter = options.filter ?? 'all';
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
  const offsetRaw = Number.parseInt(options.cursor ?? '0', 10);
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;

  const filtered = items.filter((item) => {
    if (filter === 'agents') return item.waiting_for === 'agent';
    if (filter === 'humans') return item.waiting_for === 'human';
    return true;
  });

  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + page.length;

  return {
    items: page,
    counters: countAttentionItems(filtered),
    total: filtered.length,
    next_cursor: nextOffset < filtered.length ? String(nextOffset) : null,
  };
}
