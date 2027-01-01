// lib/shared/errors.ts
// Domain error envelope per MCP Contract v0.8.0 §6.
// Used by both transports (REST /api/agent/* and native MCP POST /mcp).

export interface DomainErrorBody {
  code: number;
  type: string;
  message: string;
  /** Можно ли повторить вызов (с учётом Retry-After/refetch) и что делать. */
  retryable: boolean;
  suggested_action: string;
  /** Структурированные детали (например, used/max/remaining/resets_at квоты). */
  data?: Record<string, unknown>;
}

export interface DomainErrorPolicy {
  retryable: boolean;
  suggested_action: string;
}

/**
 * Матрица политик для каждого типа ошибки (ONIT-96).
 *
 * retryable=true — тот же вызов (после Retry-After или refetch/нового
 * version/checksum) имеет смысл повторить. retryable=false — сначала нужно
 * исправить запрос/состояние либо остановиться и передать человеку.
 */
export const DOMAIN_ERROR_MATRIX: Readonly<Record<string, DomainErrorPolicy>> = {
  // Валидация и клиентские ошибки (не повторять без исправления)
  invalid_params: {
    retryable: false,
    suggested_action: 'Fix the invalid parameters and call again; do not retry the request unchanged.',
  },
  payload_too_large: {
    retryable: false,
    suggested_action: 'Reduce the request body size (see data.limit_bytes) and call again.',
  },
  relation_self_link: {
    retryable: false,
    suggested_action: 'Pass two different task ids for the relation.',
  },
  subtask_assignee_forbidden: {
    retryable: false,
    suggested_action: 'Assign the subtask to an active human worker of this workspace.',
  },
  unsupported_document_type: {
    retryable: false,
    suggested_action: 'Only markdown documents support section updates; choose a markdown document.',
  },
  unsupported_attachment_type: {
    retryable: false,
    suggested_action:
      'This attachment format is not supported for reading (supported: txt, md, csv, json, log, xlsx, docx, pptx). Ask for another file or download it.',
  },
  document_id_required: {
    retryable: false,
    suggested_action: 'Pass document_id from search_docs/get_doc; the workspace already has documents.',
  },
  max_files_limit_reached: {
    retryable: false,
    suggested_action: 'Remove an existing file or ask a human; the file limit is reached.',
  },
  max_file_size_exceeded: {
    retryable: false,
    suggested_action: 'Shorten the content so it fits within max_file_bytes.',
  },
  max_total_size_exceeded: {
    retryable: false,
    suggested_action: 'Reduce the content size so the workspace total fits within max_total_bytes.',
  },
  invalid_request: {
    retryable: false,
    suggested_action: 'Fix the request fields and call again; do not retry unchanged.',
  },

  // Доступ и аутентификация
  unauthorized: {
    retryable: false,
    suggested_action: 'Stop and check the API key: it is missing, invalid, expired or revoked.',
  },
  invalid_credentials: {
    retryable: false,
    suggested_action: 'Check the agent key in the Authorization header.',
  },
  forbidden: {
    retryable: false,
    suggested_action: 'Stop: the request is outside the API key workspace or scope.',
  },
  forbidden_workspace: {
    retryable: false,
    suggested_action: 'Use the workspace bound to the API key; do not retry with another workspace_id.',
  },
  tool_not_permitted: {
    retryable: false,
    suggested_action: 'Ask an administrator to add this tool to allowed_tools for the API key; do not retry.',
  },
  agent_not_allowed: {
    retryable: false,
    suggested_action: 'Use agent_name matching the API key identity (or omit it); do not retry with another name.',
  },
  origin_not_allowed: {
    retryable: false,
    suggested_action: 'Stop: the request Origin is not allowed to call the MCP endpoint.',
  },
  task_forbidden: {
    retryable: false,
    suggested_action: 'Only edit tasks created by this agent or assigned to it; do not retry this task.',
  },
  relation_not_owned: {
    retryable: false,
    suggested_action: 'Only remove relations created by this agent; ask a human to remove relations created by others.',
  },

  // Не найдено
  task_not_found: {
    retryable: false,
    suggested_action: 'Refresh the task list or call get_task_context; do not retry the same task_id.',
  },
  worker_not_found: {
    retryable: false,
    suggested_action: 'Check target_agent via get_workspace_settings; do not retry with the same value.',
  },
  blocker_not_found: {
    retryable: false,
    suggested_action: 'Verify the blocked_by task_id exists in this workspace or omit it.',
  },
  relation_not_for_task: {
    retryable: false,
    suggested_action: 'Check relation_id and task_id via get_task_context; do not retry unchanged.',
  },
  document_not_found: {
    retryable: false,
    suggested_action: 'Call search_docs or get_doc to choose an existing document_id.',
  },
  heading_not_found: {
    retryable: false,
    suggested_action: 'Call get_doc to read available headings and retry with an existing heading.',
  },
  execution_not_found: {
    retryable: false,
    suggested_action: 'Check execution_id; the execution may already be closed or expired.',
  },

  // Конфликты и состояние
  version_conflict: {
    retryable: true,
    suggested_action: 'Refetch the task or document, apply your change to the new version or checksum, then retry.',
  },
  idempotency_key_conflict: {
    retryable: false,
    suggested_action: 'Use a new idempotency_key for a different request; do not reuse this key.',
  },
  idempotency_in_progress: {
    retryable: true,
    suggested_action: 'Wait a few seconds and retry with the same idempotency_key.',
  },
  task_escalated: {
    retryable: false,
    suggested_action: 'Wait for a human to resolve the escalation and refetch the task; do not mutate it now.',
  },
  task_has_human_activity: {
    retryable: false,
    suggested_action: 'Ask a human to resolve or delete the task; an agent cannot delete it.',
  },
  relation_task_done: {
    retryable: false,
    suggested_action: 'Choose a non-done task for the relation or ask a human to reopen it.',
  },
  relation_active_execution: {
    retryable: true,
    suggested_action: 'Wait for the active execution to finish, refetch the task and retry.',
  },
  already_claimed: {
    retryable: false,
    suggested_action: 'Choose another unblocked task; do not retry the claim on this task.',
  },
  circular_dependency: {
    retryable: false,
    suggested_action: 'Change blocked_by to avoid the dependency cycle; do not retry unchanged.',
  },
  subtask_completion_required: {
    retryable: false,
    suggested_action: 'Do not close a subtask via move_task; its human assignee closes it through review.',
  },
  subtask_limit_reached: {
    retryable: false,
    suggested_action: 'Create a separate parent task instead of another subtask.',
  },
  blocker_failed: {
    retryable: false,
    suggested_action: 'Fix the blocked_by reference or the failed batch item, then send a new batch.',
  },
  review_approval_required: {
    retryable: false,
    suggested_action: 'Wait for human approval in review; do not move the task to done.',
  },
  attachment_filename_exists: {
    retryable: false,
    suggested_action: 'Use a different filename or read the existing attachment from the task.',
  },
  document_not_ready: {
    retryable: true,
    suggested_action: 'Wait until the document status becomes ready (get_doc), then retry.',
  },
  ambiguous_heading: {
    retryable: false,
    suggested_action: 'Read document headings via get_doc and use a unique heading or mode.',
  },
  duplicate_document_content: {
    retryable: false,
    suggested_action: 'Change the content or edit the existing document; duplicate content is rejected.',
  },
  history_doc_disabled: {
    retryable: false,
    suggested_action: 'Pass an existing document_id or ask a human to restore the board history document.',
  },
  stale_claim: {
    retryable: false,
    suggested_action: 'The lease or execution is no longer current; stop using this execution_id.',
  },
  claim_closed: {
    retryable: false,
    suggested_action: 'The execution is already closed; do not retry the same terminal call.',
  },
  lease_expired: {
    retryable: false,
    suggested_action: 'The lease expired and the task was requeued; lease the task again if still needed.',
  },
  terminal_required: {
    retryable: false,
    suggested_action: 'Call ops_terminal for the current execution first.',
  },
  task_already_claimed: {
    retryable: false,
    suggested_action: 'Do not lease or claim again; the task is already being executed.',
  },

  // 410
  undo_window_expired: {
    retryable: false,
    suggested_action: 'The undo window (5 minutes) has expired; make a new change or ask a human.',
  },

  // 422
  quota_exceeded: {
    retryable: false,
    suggested_action:
      'Do not retry now: wait until data.resets_at (UTC) or ask a human to raise the limit; use send_message_to_chat for status, move in_progress tasks to backlog, then stop.',
  },
  secret_detected: {
    retryable: false,
    suggested_action: 'Remove secrets from the content and retry the update.',
  },
  invalid_terminal_transition: {
    retryable: false,
    suggested_action: 'Call ops_terminal only for an open execution owned by this runtime.',
  },

  // 429 — временные лимиты, повторять после паузы
  rate_limited: {
    retryable: true,
    suggested_action: 'Wait for the Retry-After header seconds (exponential backoff), then retry.',
  },
  task_creation_rate_limit: {
    retryable: true,
    suggested_action: 'Wait 60 seconds (Retry-After header), then retry; reduce the create_task rate.',
  },
  request_rate_limit: {
    retryable: true,
    suggested_action: 'Wait for the Retry-After header seconds, then retry with a lower request rate.',
  },

  // 5xx — временные сбои
  internal_error: {
    retryable: true,
    suggested_action: 'Retry once after 2 seconds; if the error repeats, stop and report the failure.',
  },
  dispatch_unavailable: {
    retryable: true,
    suggested_action: 'Retry with exponential backoff; dispatch may be temporarily unavailable.',
  },
  quota_unavailable: {
    retryable: true,
    suggested_action: 'Retry with exponential backoff; the quota check is temporarily unavailable.',
  },
};

/** Политика ошибки по type; неизвестный тип получает fallback по HTTP-коду. */
export function errorPolicyFor(type: string, code?: number): DomainErrorPolicy {
  const known = DOMAIN_ERROR_MATRIX[type];
  if (known) return known;
  if (typeof code === 'number' && code >= 500) {
    return {
      retryable: true,
      suggested_action: 'Retry once after a short delay; if the error persists, stop and report it.',
    };
  }
  return {
    retryable: false,
    suggested_action: 'Read the error message, fix the cause and retry only if the request changed.',
  };
}

export interface DomainErrorExtra {
  retryable?: boolean;
  suggestedAction?: string;
  data?: Record<string, unknown>;
}

/**
 * DomainError carries an HTTP-compatible code and a stable `type`
 * from the contract §6 error matrix. Both transports serialize it
 * into the same envelope: { error: { code, type, message, retryable, suggested_action, data? } }.
 */
export class DomainError extends Error {
  readonly code: number;
  readonly type: string;
  /**
   * Сколько секунд клиенту ждать перед повтором (только для 429).
   * Транспорты превращают его в HTTP-заголовок `Retry-After`.
   */
  readonly retryAfterSeconds?: number;
  readonly retryable: boolean;
  readonly suggestedAction: string;
  readonly data?: Record<string, unknown>;

  constructor(
    code: number,
    type: string,
    message: string,
    retryAfterSeconds?: number,
    extra?: DomainErrorExtra
  ) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.type = type;
    this.retryAfterSeconds = retryAfterSeconds;
    const policy = errorPolicyFor(type, code);
    this.retryable = extra?.retryable ?? policy.retryable;
    this.suggestedAction = extra?.suggestedAction ?? policy.suggested_action;
    this.data = extra?.data;
  }

  toBody(): DomainErrorBody {
    const body: DomainErrorBody = {
      code: this.code,
      type: this.type,
      message: this.message,
      retryable: this.retryable,
      suggested_action: this.suggestedAction,
    };
    if (this.data) body.data = this.data;
    return body;
  }
}

/** Восстановить DomainError из сериализованного конверта (MCP success:false и т.п.). */
export function domainErrorFromBody(input: unknown): DomainError {
  const raw = (input && typeof input === 'object' ? input : {}) as {
    code?: unknown;
    type?: unknown;
    message?: unknown;
    retryable?: unknown;
    suggested_action?: unknown;
    data?: unknown;
  };
  const code = typeof raw.code === 'number' && Number.isFinite(raw.code) ? raw.code : 500;
  const type =
    typeof raw.type === 'string' && raw.type.trim() ? raw.type : 'internal_error';
  const message = typeof raw.message === 'string' ? raw.message : 'Unknown error.';
  return new DomainError(code, type, message, undefined, {
    retryable: typeof raw.retryable === 'boolean' ? raw.retryable : undefined,
    suggestedAction:
      typeof raw.suggested_action === 'string' && raw.suggested_action
        ? raw.suggested_action
        : undefined,
    data:
      raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
        ? (raw.data as Record<string, unknown>)
        : undefined,
  });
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
export interface QuotaExceededDetails {
  used: number;
  max: number;
  remaining: number;
  resets_at: string;
  kind?: string;
}

export const quotaExceeded = (
  message = 'AI mutation quota exhausted. Wait for the daily reset or ask a human to raise the limit.',
  details?: QuotaExceededDetails
) =>
  new DomainError(422, 'quota_exceeded', message, undefined, {
    data: details
      ? {
          used: details.used,
          max: details.max,
          remaining: details.remaining,
          resets_at: details.resets_at,
          ...(details.kind ? { kind: details.kind } : {}),
        }
      : undefined,
  });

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