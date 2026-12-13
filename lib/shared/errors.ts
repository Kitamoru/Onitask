// lib/shared/errors.ts
// Domain error envelope per MCP Contract v0.8.0 §6.
// Used by both transports (REST /api/agent/* and native MCP POST /mcp).

export interface DomainErrorBody {
  code: number;
  type: string;
  message: string;
}

/**
 * DomainError carries an HTTP-compatible code and a stable `type`
 * from the contract §6 error matrix. Both transports serialize it
 * into the same envelope: { error: { code, type, message } }.
 */
export class DomainError extends Error {
  readonly code: number;
  readonly type: string;
  /**
   * Сколько секунд клиенту ждать перед повтором (только для 429).
   * Транспорты превращают его в HTTP-заголовок `Retry-After`.
   */
  readonly retryAfterSeconds?: number;

  constructor(
    code: number,
    type: string,
    message: string,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.type = type;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  toBody(): DomainErrorBody {
    return { code: this.code, type: this.type, message: this.message };
  }
}

// ============================================================================
// Factory helpers — one per contract §6 row used by the agent surface
// ============================================================================

export const unauthorized = (message = 'Missing, invalid or revoked API key.') =>
  new DomainError(401, 'unauthorized', message);

export const forbidden = (message = 'workspace_id does not match the key scope.') =>
  new DomainError(403, 'forbidden', message);

export const toolNotPermitted = (toolName: string) =>
  new DomainError(
    403,
    'tool_not_permitted',
    `Tool '${toolName}' is not in allowed_tools for this API key.`
  );

/**
 * INV 9 / ADR R2: личность агента берётся ТОЛЬКО из ключа (`mcp_agent_keys.agent_name`).
 * Имя из тела запроса — лишь утверждение (assert-match); несовпадение → 403.
 * Тот же тип, что у ops-поверхности (`agent_not_allowed`), чтобы клиент
 * разбирал один код на обоих транспортах.
 */
export const agentNotAllowed = (
  message = 'agent_name does not match the API key identity.',
) => new DomainError(403, 'agent_not_allowed', message);

export const invalidParams = (message: string) =>
  new DomainError(400, 'invalid_params', message);

export const taskNotFound = () =>
  new DomainError(404, 'task_not_found', 'Task not found in this workspace.');

export const workerNotFound = (agentName: string) =>
  new DomainError(
    404,
    'worker_not_found',
    `Worker "${agentName}" not found or inactive in this workspace.`
  );

/**
 * TASK-PERM / SUB-01: агент не автор и не исполнитель задачи.
 * Тот же смысл, что 403 у PATCH /api/tasks/[id], но в конверте агентской
 * поверхности (contract §6).
 */
export const taskForbidden = (
  message = 'Agent may only edit tasks it created or is assigned to.',
) => new DomainError(403, 'task_forbidden', message);

/**
 * escalate_task: «Agent MUST stop mutating the task until a human resolves it».
 * Эскалированная задача заморожена для агента — снимает флаг только человек.
 */
export const taskEscalated = () =>
  new DomainError(
    409,
    'task_escalated',
    'Task is escalated to a human (needs_human). Agent must not mutate it until a human resolves the escalation.',
  );

/**
 * delete_task: на задаче есть следы человека, которые агент не вправе унести
 * вместе с ней. Удаление агентом — необратимая операция, поэтому любой
 * человеческий вклад (комментарий, вложение, чужая подзадача, чужая связь)
 * блокирует её целиком, а не «переносится» молча.
 */
export const taskHasHumanActivity = (detail: string) =>
  new DomainError(
    409,
    'task_has_human_activity',
    `Task has human activity and cannot be deleted by an agent: ${detail}. Ask a human to resolve it.`,
  );

/**
 * add_relation / remove_relation: задача не может блокировать саму себя.
 * Проверяется до RPC, чтобы не тратить квоту и не писать аудит на заведомо
 * отказной вызов (RPC поднимает то же исключение 'task_cannot_block_itself').
 */
export const relationSelfLink = () =>
  new DomainError(
    400,
    'relation_self_link',
    'A task cannot be linked to itself. Pass two different task ids.',
  );

/**
 * add_relation: одна из задач уже в done. RPC create_task_block_relation
 * поднимает 'blocker_already_done' / 'dependent_already_done'.
 */
export const relationTaskDone = (detail: string) =>
  new DomainError(
    409,
    'relation_task_done',
    `Relation refused: ${detail}.`,
  );

/** add_relation / remove_relation: у затронутой задачи открыт execution. */
export const relationActiveExecution = (detail: string) =>
  new DomainError(
    409,
    'relation_active_execution',
    `Relation refused: ${detail}. Adding or removing a relation changes is_blocked and version of the dependent task, which would break the running execution's CAS. Wait for it to finish.`,
  );

/** remove_relation: связь создана не этим агентом (включая NULL — fail-closed). */
export const relationNotOwned = () =>
  new DomainError(
    403,
    'relation_not_owned',
    'This relation was not created by this agent. An agent may only remove relations it created itself; ask a human to remove someone else\'s relation.',
  );

/** remove_relation: связь существует, но не инцидентна переданной задаче. */
export const relationNotForTask = () =>
  new DomainError(
    404,
    'relation_not_for_task',
    'The relation does not belong to the given task_id.',
  );

/** add_comment: тело комментария. */
export const commentBodyInvalid = (detail: string) =>
  new DomainError(400, 'invalid_params', detail);

/** SUB-01: подзадачу нельзя назначить AI-агенту (ADR-2026-09-30). */
export const subtaskAssigneeForbidden = () =>
  new DomainError(
    400,
    'subtask_assignee_forbidden',
    'A subtask can only be assigned to an active human worker of this workspace.',
  );

/** SUB-01: потолок подзадач на родителя (CHECK tasks_subtask_index_check). */
export const subtaskLimitReached = (max: number) =>
  new DomainError(
    409,
    'subtask_limit_reached',
    `Parent task already has the maximum of ${max} subtasks.`,
  );

/**
 * SUB-01: подзадачу нельзя закрыть перемещением.
 * move_task по подзадаче в `done` запрещён: закрывает подзадачу её исполнитель
 * через ревью (человеческий путь submit_task → review_action). Инструмента
 * закрытия подзадачи у агента больше нет — он не создаёт подзадачи и не
 * закрывает чужие.
 */
export const subtaskCompletionRequired = () =>
  new DomainError(
    409,
    'subtask_completion_required',
    'A subtask cannot be moved to done with move_task: agents neither create nor close subtasks. ' +
      'The subtask is closed by its assignee through review (human path).',
  );

export const blockerNotFound = () =>
  new DomainError(
    404,
    'blocker_not_found',
    'Task specified in blocked_by does not exist in this workspace.'
  );

export const versionConflict = () =>
  new DomainError(
    409,
    'version_conflict',
    'Task was modified by another client. Refetch and retry.'
  );

export const alreadyClaimed = () =>
  new DomainError(
    409,
    'already_claimed',
    'Task is already claimed by another assignee.'
  );

export const circularDependency = () =>
  new DomainError(
    409,
    'circular_dependency',
    'blocked_by creates a dependency cycle. Task cannot block itself transitively.'
  );

/**
 * Квота мутаций исчерпана. Текст собирает вызывающий (checkAndDecrementQuota):
 * «использовано X из Y, сброс в 00:00 UTC» — агент должен понимать, сколько
 * осталось и когда ждать, а не разбирать общий отказ.
 */
export const quotaExceeded = (
  message = 'AI mutation quota exhausted. Wait for the daily reset or ask a human to raise the limit.'
) => new DomainError(422, 'quota_exceeded', message);

export const rateLimited = (retryAfterSeconds: number) =>
  new DomainError(
    429,
    'rate_limited',
    `Infrastructure rate limit hit. Retry after ${retryAfterSeconds}s.`,
    retryAfterSeconds
  );

export const taskCreationRateLimit = (maxPerMinute: number) =>
  new DomainError(
    429,
    'task_creation_rate_limit',
    `Rate limit exceeded: max ${maxPerMinute} tasks/min per agent. Retry after 60s.`,
    60
  );

/**
 * Общий лимит запросов агента (contract §10): счётчик запросов за минуту
 * на агента, общий для MCP и REST-транспортов. Отдельный лимит на
 * create_task (taskCreationRateLimit) остаётся более жёстким.
 */
export const requestRateLimit = (
  maxPerMinute: number,
  retryAfterSeconds = 60
) =>
  new DomainError(
    429,
    'request_rate_limit',
    `Rate limit exceeded: max ${maxPerMinute} requests/min per agent. Retry after ${retryAfterSeconds}s.`,
    retryAfterSeconds
  );

export const internalError = (message = 'Internal server error.') =>
  new DomainError(500, 'internal_error', message);

/**
 * Normalize any thrown value into a DomainError.
 */
export function toDomainError(err: unknown): DomainError {
  if (err instanceof DomainError) return err;
  if (err instanceof Error) return internalError(err.message);
  return internalError(String(err));
}