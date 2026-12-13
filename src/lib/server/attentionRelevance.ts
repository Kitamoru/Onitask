/**
 * Релевантность пункта очереди «Требует внимания».
 *
 * Пункт показывается только тому, кому он относится: постановщику задачи,
 * её исполнителю или ревьюеру — либо владельцу/администратору доски.
 * Без этого фильтра пользователь видит чужие сигналы: падение агента по
 * задаче коллеги, ревью чужой сдачи, перегрузку другого участника.
 *
 * Чистый модуль без БД: роут отдаёт строки, правила живут здесь и
 * проверяются unit-тестами (tests/lib/attentionRelevance.test.ts).
 */

/** Строка workers — участник доски. */
export interface AttentionViewerWorkerRow {
  id: string;
  workspace_id: string;
  type: string | null;
  role: string | null;
  source_id: string | null;
}

/** Данные задачи, нужные для решения о релевантности. */
export interface AttentionTaskInfo {
  workspace_id: string;
  created_by: string | null;
  assigned_to: string | null;
  reviewer_id: string | null;
}

/** Кто смотрит очередь: мои worker id по доскам и доски с правами админа. */
export interface AttentionViewerScope {
  /** worker id участника по доске. */
  workerIdsByWorkspace: Map<string, Set<string>>;
  /** Доски, где участник — владелец или администратор. */
  adminWorkspaceIds: Set<string>;
}

/** Минимальный вид пункта, нужный для решения о релевантности. */
export interface AttentionRelevanceCandidate {
  kind: string;
  ref_id: string;
  task_id: string | null;
  workspace_id: string;
}

/**
 * Собирает «зрителя» очереди из его собственных строк workers.
 *
 * На вход идут ТОЛЬКО строки текущего пользователя (source_id = profiles.id):
 * агентов в зрителе быть не может — сигналы смотрит человек.
 */
export function buildAttentionViewerScope(
  workers: AttentionViewerWorkerRow[],
): AttentionViewerScope {
  const workerIdsByWorkspace = new Map<string, Set<string>>();
  const adminWorkspaceIds = new Set<string>();

  for (const worker of workers) {
    const ids = workerIdsByWorkspace.get(worker.workspace_id) ?? new Set<string>();
    ids.add(worker.id);
    workerIdsByWorkspace.set(worker.workspace_id, ids);
    if (worker.role === 'owner' || worker.role === 'admin') {
      adminWorkspaceIds.add(worker.workspace_id);
    }
  }

  return { workerIdsByWorkspace, adminWorkspaceIds };
}

/**
 * Относится ли пункт ко мне.
 *
 * · владелец/админ доски видит всё;
 * · перегрузка — сигнал про конкретного участника, её вижу только я сам;
 * · остальные пункты — про задачу: её постановщик, исполнитель или ревьюер.
 */
export function isAttentionItemRelevant(
  item: AttentionRelevanceCandidate,
  scope: AttentionViewerScope,
  taskInfoById: Record<string, AttentionTaskInfo | undefined>,
): boolean {
  if (scope.adminWorkspaceIds.has(item.workspace_id)) return true;

  const myIds = scope.workerIdsByWorkspace.get(item.workspace_id);
  if (!myIds || myIds.size === 0) return false;

  // Перегрузка: ref_id — worker перегруженного участника.
  if (item.kind === 'overload') return myIds.has(item.ref_id);

  if (!item.task_id) return false;
  const task = taskInfoById[item.task_id];
  if (!task) return false;

  return (
    (Boolean(task.created_by) && myIds.has(task.created_by as string)) ||
    (Boolean(task.assigned_to) && myIds.has(task.assigned_to as string)) ||
    (Boolean(task.reviewer_id) && myIds.has(task.reviewer_id as string))
  );
}

/** Оставляет только те пункты, которые относятся ко мне. */
export function filterRelevantAttentionItems<T extends AttentionRelevanceCandidate>(
  items: T[],
  scope: AttentionViewerScope,
  taskInfoById: Record<string, AttentionTaskInfo | undefined>,
): T[] {
  return items.filter((item) => isAttentionItemRelevant(item, scope, taskInfoById));
}
