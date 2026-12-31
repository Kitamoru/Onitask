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
 *   stopped   ← stopped_tasks (ONIT-86), dispatch_blocked=true
 *   question  ← pending_escalations с escalation_reason='insufficient_context' (ONIT-108).
 */

export const ATTENTION_KINDS = [
  'question',
  'decision',
  'checkpoint',
  'failed',
  'unblocked',
  'review',
  'overload',
  'waiting_agent',
  'stopped',
] as const;

export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export type AttentionWaitingFor = 'agent' | 'human';

export type AttentionFilter = 'all' | 'agents' | 'humans' | 'snoozed';

export interface AttentionItem {
  /** Стабильный ключ пункта: `${kind}:${ref_id}` */
  id: string;
  kind: AttentionKind;
  ref_id: string;
  task_id: string | null;
  workspace_id: string;
  title: string;
  meta: string | null;
  /** Агент, которому принадлежит сигнал (эскалация, падение, снятый блокер). */
  agent_name: string | null;
  /** Человек-исполнитель (ревью, снятый блокер, перегруженный участник). */
  assignee_name: string | null;
  /** Пункт отложен до утра (прототип v11, вкладка «Отложенные»). */
  snoozed: boolean;
  /** Номер задачи в доске («ALP-41») — как в прототипе. */
  full_id: string | null;
  waiting_for: AttentionWaitingFor;
  age_hours: number | null;
  actions: string[];
  /** Остановленная задача: есть ли доступный агент для «Продолжить». */
  resume_available?: boolean;
}

export interface AttentionReviewRow {
  id: string;
  title: string;
  workspace_id: string;
  reviewer_id: string | null;
  /** Исполнитель сдачи — им подписан прототип: «Сдача на проверке · исполнитель: …». */
  assigned_to?: string | null;
  /** Номер задачи в доске — собирается в full_id («ALP-41»). */
  task_number?: number | null;
  moved_to_column_at: string | null;
}

export interface AttentionEscalationRow {
  id: string;
  title: string;
  workspace_id: string;
  escalation_reason: string | null;
  /** Имя агента, которому назначена задача (pending_escalations.assigned_agent). */
  assigned_agent?: string | null;
  /** Номер задачи в доске — собирается в full_id («ALP-41»). */
  task_number?: number | null;
  moved_to_column_at: string | null;
}

export interface AttentionOrphanRow {
  id: string;
  title: string;
  workspace_id: string;
  assigned_to: string | null;
  /** Имя исполнителя (orphan_blockers.assignee_name). */
  assignee_name?: string | null;
  /** Номер задачи в доске — собирается в full_id («ALP-41»). */
  task_number?: number | null;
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

/** Строка вьюхи stopped_tasks (ONIT-86). */
export interface AttentionStoppedRow {
  task_id: string;
  workspace_id: string;
  title: string;
  task_number?: number | null;
  moved_to_column_at: string | null;
  stopped_at: string | null;
  stopped_by_name?: string | null;
  stop_reason?: string | null;
  execution_id?: string | null;
  agent_name?: string | null;
  resume_agent_name?: string | null;
  resume_available?: boolean | null;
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
  /** ONIT-86: остановленные задачи (вьюха stopped_tasks). */
  stoppedRows?: AttentionStoppedRow[];
  /** task_id → title для прогонов агента (в agent_runs названия задачи нет) */
  taskTitles?: Record<string, string>;
  /** task_id → номер задачи (для full_id упавших прогонов). */
  taskNumbers?: Record<string, number | null>;
  /** workspace_id → префикс доски («ALP»): из него собирается full_id. */
  taskPrefixByWorkspace?: Record<string, string>;
}

export interface AttentionCounters {
  all: number;
  agents: number;
  humans: number;
  /** Отложенные пункты — для вкладки «Отложенные». */
  snoozed: number;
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
  checkpoint: ['checkpoint'],
  failed: ['retry', 'open'],
  unblocked: ['return_to_work'],
  review: ['review'],
  overload: ['reassign'],
  waiting_agent: ['notify'],
  stopped: ['resume', 'release_task', 'open'],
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

/** Пункт очереди до пометки состояния: флаг `snoozed` проставляет сборка. */
type AttentionItemDraft = Omit<AttentionItem, 'snoozed'>;

/**
 * Собирает пункты из источников, отбрасывая обработанные.
 *
 * Отложенные (snoozed_until в будущем) не отбрасываются: они помечаются
 * флагом `snoozed` и живут в своей вкладке — иначе «Отложить до завтра»
 * был бы необратимой потерей пункта (прототип v11).
 */
function assembleAttentionItems(input: BuildAttentionQueueInput): AttentionItem[] {
  const now = input.now ?? new Date();
  const workerTypeById = new Map(input.workerRows.map((worker) => [worker.id, worker.type]));
  const workerNameById = new Map(input.workerRows.map((worker) => [worker.id, worker.display_name]));
  const processed = new Set<string>();
  const snoozed = new Set<string>();
  for (const row of input.stateRows) {
    const key = stateKey(row.workspace_id, row.item_kind, row.item_ref);
    if (row.processed_at) processed.add(key);
    if (row.snoozed_until && new Date(row.snoozed_until).getTime() > now.getTime()) {
      snoozed.add(key);
    }
  }

  // Номер задачи в доске («ALP-41»): префикс доски + task_number.
  const prefixByWorkspace = input.taskPrefixByWorkspace ?? {};
  const fullId = (workspaceId: string, taskNumber: number | null | undefined): string | null => {
    const prefix = prefixByWorkspace[workspaceId];
    if (!prefix || !taskNumber) return null;
    return `${prefix}-${taskNumber}`;
  };

  const items: AttentionItem[] = [];
  const push = (item: AttentionItemDraft) => {
    const key = stateKey(item.workspace_id, item.kind, item.ref_id);
    if (processed.has(key)) return;
    items.push({ ...item, snoozed: snoozed.has(key) });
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
      agent_name: null,
      assignee_name: workerNameById.get(row.assigned_to ?? '') ?? null,
      full_id: fullId(row.workspace_id, row.task_number),
      waiting_for: 'human',
      age_hours: hoursSince(row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND.review,
    });
  }

  for (const row of input.escalationRows) {
    // ONIT-71/108: pending_escalations размечен по причине:
    // checkpoint — контрольная точка, insufficient_context — вопрос агента,
    // остальные — обычное решение.
    const escalationKind: AttentionKind =
      row.escalation_reason === 'checkpoint'
        ? 'checkpoint'
        : row.escalation_reason === 'insufficient_context'
          ? 'question'
          : 'decision';
    push({
      id: `${escalationKind}:${row.id}`,
      kind: escalationKind,
      ref_id: row.id,
      task_id: row.id,
      workspace_id: row.workspace_id,
      title: row.title,
      meta: row.escalation_reason,
      agent_name: row.assigned_agent ?? null,
      // Номер задачи во вьюхе нет — берём из taskNumbers (см. роут очереди).
      full_id: fullId(row.workspace_id, input.taskNumbers?.[row.id] ?? row.task_number),
      assignee_name: null,
      waiting_for: 'human',
      age_hours: hoursSince(row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND[escalationKind],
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
      agent_name:
        row.assigned_to && workerTypeById.get(row.assigned_to) === 'agent'
          ? (workerNameById.get(row.assigned_to) ?? null)
          : null,
      assignee_name: row.assignee_name ?? null,
      full_id: fullId(row.workspace_id, input.taskNumbers?.[row.id] ?? row.task_number),
      // Ждёт тот, на ком висит задача: агент сам вернуть её в работу не может.
      waiting_for: row.assigned_to && workerTypeById.get(row.assigned_to) === 'agent' ? 'agent' : 'human',
      age_hours: hoursSince(row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND.unblocked,
    });
  }

  // ONIT-86: остановленные задачи. ref_id — последний execution (иначе
  // task_id): повторная остановка после продолжения даёт новый execution и
  // новый пункт, а не тот же самый.
  const stoppedRows = input.stoppedRows ?? [];
  for (const row of stoppedRows) {
    const refId = row.execution_id ?? row.task_id;
    const metaParts: string[] = [];
    if (row.stop_reason) metaParts.push(`Причина: ${row.stop_reason}`);
    if (row.stopped_by_name) metaParts.push(`Остановил: ${row.stopped_by_name}`);
    push({
      id: `stopped:${refId}`,
      kind: 'stopped',
      ref_id: refId,
      task_id: row.task_id,
      workspace_id: row.workspace_id,
      title: row.title,
      meta: metaParts.length > 0 ? metaParts.join(' · ') : null,
      agent_name: row.agent_name ?? null,
      assignee_name: null,
      full_id: fullId(row.workspace_id, input.taskNumbers?.[row.task_id] ?? row.task_number),
      waiting_for: 'human',
      age_hours: hoursSince(row.stopped_at ?? row.moved_to_column_at, now),
      actions: ACTIONS_BY_KIND.stopped,
      resume_available: row.resume_available ?? true,
    });
  }

  // Одна задача — один сигнал. Если по задаче уже есть карточка эскалации
  // (decision/checkpoint) или остановки, failed-пункты по ней не показываем;
  // несколько упавших прогонов одной задачи сворачиваем в один пункт с
  // последней ошибкой и числом попыток — иначе очередь превращается в спам.
  const escalatedTaskKeys = new Set(
    input.escalationRows.map((row) => `${row.workspace_id}:${row.id}`),
  );
  const stoppedTaskKeys = new Set(
    stoppedRows.map((row) => `${row.workspace_id}:${row.task_id}`),
  );
  const failedByTask = new Map<string, { row: AttentionFailedRunRow; count: number }>();
  const failedWithoutTask: AttentionFailedRunRow[] = [];
  for (const row of input.failedRunRows) {
    if (row.task_id && escalatedTaskKeys.has(`${row.workspace_id}:${row.task_id}`)) continue;
    if (row.task_id && stoppedTaskKeys.has(`${row.workspace_id}:${row.task_id}`)) continue;
    if (!row.task_id) {
      failedWithoutTask.push(row);
      continue;
    }
    const key = `${row.workspace_id}:${row.task_id}`;
    const existing = failedByTask.get(key);
    if (!existing) {
      failedByTask.set(key, { row, count: 1 });
      continue;
    }
    existing.count += 1;
    const existingTime = existing.row.finished_at ? Date.parse(existing.row.finished_at) : NaN;
    const rowTime = row.finished_at ? Date.parse(row.finished_at) : NaN;
    const rowIsNewer =
      (Number.isFinite(rowTime) && (!Number.isFinite(existingTime) || rowTime > existingTime)) ||
      (!Number.isFinite(rowTime) &&
        !Number.isFinite(existingTime) &&
        row.id.localeCompare(existing.row.id) > 0);
    if (rowIsNewer) existing.row = row;
  }

  const failedGroups = [
    ...Array.from(failedByTask.values()),
    ...failedWithoutTask.map((row) => ({ row, count: 1 })),
  ];
  for (const { row, count } of failedGroups) {
    const title = row.task_id ? (input.taskTitles?.[row.task_id] ?? 'Задача агента') : 'Запуск агента';
    const baseMeta = row.error_text ?? row.error_code;
    const meta =
      count > 1
        ? [baseMeta, `попыток: ${count}`].filter(Boolean).join(' · ') || null
        : baseMeta;
    push({
      id: `failed:${row.id}`,
      kind: 'failed',
      ref_id: row.id,
      task_id: row.task_id,
      workspace_id: row.workspace_id,
      title,
      meta,
      full_id: row.task_id ? fullId(row.workspace_id, input.taskNumbers?.[row.task_id]) : null,
      agent_name: null,
      assignee_name: null,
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
      // У перегрузки нет задачи — прототип показывает в строке имя участника.
      full_id: row.display_name ?? null,
      meta: `${numberValue(row.total_load)} / ${numberValue(row.threshold)}`,
      agent_name: null,
      assignee_name: row.display_name ?? null,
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
      full_id: null,
      agent_name: row.agent_name,
      assignee_name: null,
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

/** Пункты очереди, доступные сейчас (без отложенных). */
export function buildAttentionQueue(input: BuildAttentionQueueInput): AttentionItem[] {
  return assembleAttentionItems(input).filter((item) => !item.snoozed);
}

/** Отложенные пункты — вкладка «Отложенные» (прототип v11). */
export function buildSnoozedAttentionQueue(input: BuildAttentionQueueInput): AttentionItem[] {
  return assembleAttentionItems(input).filter((item) => item.snoozed);
}

function emptyCounters(): AttentionCounters {
  return {
    all: 0,
    agents: 0,
    humans: 0,
    snoozed: 0,
    byKind: Object.fromEntries(ATTENTION_KINDS.map((kind) => [kind, 0])) as Record<AttentionKind, number>,
  };
}

export function countAttentionItems(items: AttentionItem[]): AttentionCounters {
  const counters = emptyCounters();
  for (const item of items) {
    // Отложенный пункт не входит в «сейчас», но виден во вкладке «Отложенные».
    if (item.snoozed) {
      counters.snoozed += 1;
      continue;
    }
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
  options: {
    filter?: AttentionFilter;
    limit?: number;
    cursor?: string | null;
    /**
     * Счётчики вкладок не зависят от активной вкладки (прототип v11):
     * «Все», «Агенты», «Люди» и «Отложенные» показывают числа по всей очереди.
     */
    counters?: AttentionCounters;
  } = {},
): AttentionPage {
  const filter = options.filter ?? 'all';
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
  const offsetRaw = Number.parseInt(options.cursor ?? '0', 10);
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;

  const filtered = items.filter((item) => {
    if (filter === 'agents') return item.waiting_for === 'agent';
    if (filter === 'humans') return item.waiting_for === 'human';
    if (filter === 'snoozed') return item.snoozed === true;
    return true;
  });

  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + page.length;

  return {
    items: page,
    counters: options.counters ?? countAttentionItems(filtered),
    total: filtered.length,
    next_cursor: nextOffset < filtered.length ? String(nextOffset) : null,
  };
}
