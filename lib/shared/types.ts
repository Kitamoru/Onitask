// lib/shared/types.ts
// Domain types for the agent surface per MCP Contract v0.8.0 §4.
// workspace_id is always resolved from the key (AgentKeyContext), never trusted from body.

import type { AgentKeyContext } from './mcpAuth';
import type { DryRunToolName } from './dryRun';
import type { DomainErrorBody } from './errors';

// ============================================================================
// Common
// ============================================================================

export type TaskColumn = 'backlog' | 'in_progress' | 'review' | 'done';

export interface TaskPreview {
  id: string;
  title: string;
  column: string;
  assigned_to: string | null;
  reviewer_id: string | null;
  version: number;
  is_inbox: boolean;
  is_blocked: boolean;
  full_id: string;
  task_number: number;
  blocking_value?: number;
  /** Родитель, если задача — подзадача (find_tasks с include_subtasks). */
  parent_task_id?: string | null;
  /**
   * Дополнительные поля — только когда листинг запрошен с fields: [...].
   * Белый список полей: lib/shared/taskFields.ts (SUPPORTED_LIST_FIELDS).
   */
  description?: string | null;
  priority?: string;
  deadline?: string | null;
  tags?: string[];
  complexity?: number | null;
  created_at?: string;
  updated_at?: string;
  needs_human?: boolean;
  /**
   * Migration 051: reason of the last review→in_progress return.
   * Same value as tasks.metadata.last_fix_reason (read path only).
   */
  fix_reason?: string;
}

/**
 * TaskSnapshot — обновлённая задача в ответе update_task / move_task.
 *
 * Зачем. Раньше мутация возвращала только task_id и version: чтобы узнать
 * новое состояние (колонку, версию, исполнителя), агент обязан был звать
 * get_task_context отдельным запросом — два вызова на одну операцию.
 * Теперь мутация возвращает актуальную строку задачи.
 */
export interface TaskSnapshot {
  id: string;
  /** «ONIT-42» / «ONIT-42-SUB-1»; null, если префикс доски недоступен. */
  full_id: string | null;
  title: string;
  column: string;
  version: number;
  priority: string;
  deadline: string | null;
  tags: string[];
  complexity: number | null;
  assigned_to: string | null;
  reviewer_id: string | null;
  is_inbox: boolean;
  is_blocked: boolean;
  needs_human: boolean;
  updated_at: string;
}

/**
 * Every domain service receives the resolved auth context
 * (workspace from key, agent_name validated) plus its tool-specific params.
 */
export interface DomainContext {
  key: AgentKeyContext;
  agentName: string;
}

export type DomainResult<T> =
  | ({ success: true } & T)
  | { success: false; error: DomainErrorBody };

/**
 * Ответ мутирующего инструмента в режиме dry_run: успешная валидация и
 * предпросмотр без записи в БД, инкремента version, списания квоты и аудита.
 */
export interface DryRunResult {
  dry_run: true;
  preview: { action: DryRunToolName } & Record<string, unknown>;
}

// ============================================================================
// get_tasks_by_column (§4.1)
// ============================================================================

export interface GetTasksByColumnParams extends DomainContext {
  column?: TaskColumn;
  limit?: number; // default 20, max 200
  assigned_to_me?: boolean;
  sort_by_blocking_value?: boolean; // only column='backlog'
  /**
   * Дополнительные поля задачи в ответе (белый список:
   * lib/shared/taskFields.ts). Без них — только базовый набор.
   */
  fields?: string[];
  /**
   * Непрозрачный keyset-курсор из next_cursor предыдущей страницы.
   * Ключ сортировки всегда заканчивается на (created_at, id) — поэтому страницы
   * не перемешиваются и не повторяются.
   */
  cursor?: string;
}

export interface GetTasksByColumnResult {
  tasks: TaskPreview[];
  /** Сколько задач в колонке всего, а не только на этой странице. */
  total: number;
  /** true, если после этой страницы остались задачи. Всегда присутствует. */
  truncated: boolean;
  /** Курсор следующей страницы; null, когда truncated = false. */
  next_cursor: string | null;
}

// ============================================================================
// find_tasks (read-only поиск)
// ============================================================================

export interface FindTasksParams extends DomainContext {
  /** full_id («ONIT-42»), номер задачи, UUID задачи или подстрока названия. */
  query: string;
  /** Подзадачи по умолчанию скрыты: у них нет task_number. */
  include_subtasks?: boolean;
  /** Искать только в этой колонке; без значения — по всей доске. */
  column?: TaskColumn;
  limit?: number; // default 20, max 200
  cursor?: string;
  /**
   * Дополнительные поля задачи в ответе (белый список:
   * lib/shared/taskFields.ts). Без них — только базовый набор.
   */
  fields?: string[];
}

export interface FindTasksResult {
  tasks: TaskPreview[];
  total: number;
  truncated: boolean;
  next_cursor: string | null;
}

// ============================================================================
// get_workspace_settings (§4.2)
// ============================================================================

export interface GetWorkspaceSettingsParams extends DomainContext {}

export interface WorkspaceSettingsPayload {
  enable_cognitive_budget: boolean;
  story_points_config: Record<string, unknown>;
  velocity_window_days: number;
  flow_config: Record<string, unknown>;
  realtime_subscription_level: 'own_tasks' | 'all';
  workspace_context: string | null;
  doc_kb_config: Record<string, unknown> | null;
  agent_active_tasks: TaskPreview[] | null;
}

export interface GetWorkspaceSettingsResult {
  settings: WorkspaceSettingsPayload;
}

// ============================================================================
// create_task (§4.3)
// ============================================================================

export interface CreateTaskParams extends DomainContext {
  title: string;
  description?: string;
  column?: 'backlog' | 'in_progress' | 'review';
  assignee?: string;
  tags?: string[];
  deadline?: string; // ISO 8601
  priority?: 'low' | 'medium' | 'high' | 'critical';
  complexity?: 1 | 2 | 3;
  blocked_by?: string; // UUID of blocker
  /**
   * Явный override политики обогащения (по умолчанию: одиночная agent-задача
   * вне inbox — light, батч/inbox/agent-assignee — skip, человеку — standard).
   */
  enrichment?: 'standard' | 'light' | 'skip';
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface CreateTaskResult {
  task: {
    task_id: string;
    task_number: number;
    full_id: string;
    title: string;
    column: string;
    created_at: string;
    version: number;
    relation_created: boolean;
  };
}

// ============================================================================
// create_tasks / update_tasks — пакетные мутации (ONIT-93)
// ============================================================================

export type BatchItemError = DomainErrorBody;

export type CreateTaskBatchItem = Omit<
  CreateTaskParams,
  keyof DomainContext | 'dry_run'
> & {
  /** Временный ключ элемента пакета; на него может ссылаться blocked_by. */
  temp_key?: string;
};

export interface CreateTasksParams extends DomainContext {
  tasks: CreateTaskBatchItem[];
  dry_run?: boolean;
}

export type CreateTasksItemResult =
  | {
      index: number;
      temp_key: string | null;
      success: true;
      task: CreateTaskResult['task'];
    }
  | {
      index: number;
      temp_key: string | null;
      success: false;
      error: BatchItemError;
    };

export interface CreateTasksResult {
  results: CreateTasksItemResult[];
  created_count: number;
  failed_count: number;
}

// ============================================================================
// update_task (§4.10) — редактирование полей задачи агентом
// ============================================================================

export type TaskPriority = 'low' | 'medium' | 'high' | 'critical';

/**
 * Поля, которые агент вправе менять. `column` сюда НЕ входит намеренно:
 * перемещение — это move_task / ops_terminal (INV-04), а не редактирование.
 * `needs_human` / `escalation_reason` / `reviewer_id` / `metadata` агент не
 * трогает: снятие эскалации и назначение ревьюера — решения человека.
 */
export interface UpdateTaskParams extends DomainContext {
  task_id: string;
  /** REQUIRED (INV-09, как у move_task): оптимистичная блокировка. */
  version: number;
  title?: string;
  description?: string;
  priority?: TaskPriority;
  /** ISO 8601; null — снять срок. */
  deadline?: string | null;
  tags?: string[];
  complexity?: 1 | 2 | 3;
  /** workers.source_id (профиль-uuid или имя агента); null — снять исполнителя. */
  assignee?: string | null;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface UpdateTaskResult {
  task_id: string;
  version: number;
  updated_fields: string[];
  updated_at: string;
  /** Актуальная задача после правки — отдельный get_task больше не нужен. */
  task: TaskSnapshot;
}

export type UpdateTaskBatchItem = Omit<
  UpdateTaskParams,
  keyof DomainContext | 'dry_run'
>;

export interface UpdateTasksParams extends DomainContext {
  /** Основное имя массива правок. */
  updates?: UpdateTaskBatchItem[];
  /** Алиас для клиентов, которые называют массив tasks. */
  tasks?: UpdateTaskBatchItem[];
  dry_run?: boolean;
}

export type UpdateTasksItemResult =
  | ({ index: number; success: true } & UpdateTaskResult)
  | {
      index: number;
      task_id: string | null;
      success: false;
      error: BatchItemError;
    };

export interface UpdateTasksResult {
  results: UpdateTasksItemResult[];
  updated_count: number;
  failed_count: number;
}

// ============================================================================
// get_subtasks (SUB-01)
// ============================================================================

export interface SubtaskPreview {
  id: string;
  parent_task_id: string;
  subtask_index: number;
  full_id: string | null;
  title: string;
  description: string | null;
  column: string;
  assigned_to: string | null;
  reviewer_id: string | null;
  deadline: string | null;
  version: number;
}

export interface GetSubtasksParams extends DomainContext {
  task_id?: string;
  /** Пакетный режим: родители, по которым нужны подзадачи. */
  task_ids?: string[];
}

export interface GetSubtasksResult {
  subtasks: SubtaskPreview[];
}

export type GetSubtasksBatchItem =
  | { task_id: string; success: true; subtasks: SubtaskPreview[] }
  | { task_id: string; success: false; error: BatchItemError };

export interface GetSubtasksBatchResult {
  results: GetSubtasksBatchItem[];
}

// ============================================================================
// move_task (§4.4)
// ============================================================================

export interface MoveTaskParams extends DomainContext {
  task_id: string;
  target_column: TaskColumn;
  version: number; // REQUIRED (v0.8.0 breaking)
  reason?: string;
  claim?: boolean;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface MoveTaskResult {
  task_id: string;
  new_column: string;
  claimed: boolean;
  version: number;
  moved_at: string;
  unblocked_ids: string[];
  /** Актуальная задача после перемещения — отдельный get_task больше не нужен. */
  task: TaskSnapshot;
}

// ============================================================================
// escalate_task (§4.5)
// ============================================================================

export type EscalationReason =
  | 'insufficient_context'
  | 'conflicting_requirements'
  | 'blocked_by'
  | 'out_of_scope';

export interface EscalateTaskParams extends DomainContext {
  task_id: string;
  reason: EscalationReason;
  suggested_action?: string;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface EscalateTaskResult {
  task_id: string;
}

// ============================================================================
// send_message_to_chat (§4.6)
// ============================================================================

export interface SendMessageAttachmentInput {
  filename: string;
  content_base64: string;
  caption?: string;
}

export interface SendMessageToChatParams extends DomainContext {
  chat_id: number;
  text: string; // max 4096
  parse_mode?: 'HTML' | 'MarkdownV2';
  /** FILE-03: UUID связанной задачи — добавляет инлайн-кнопку «Обсудить задачу» */
  task_id?: string;
  /** FILE-03: файлы агента (максимум 5, ≤2MB base64 на файл, ≤3MB суммарно) */
  attachments?: SendMessageAttachmentInput[];
}

export interface SendMessageToChatResult {
  message_id: number;
}

// ============================================================================
// get_task_context (§4.7)
// ============================================================================

export interface GetTaskContextParams extends DomainContext {
  task_id: string;
  /**
   * CTX-02: default true. workspace_context is static per workspace — omit on
   * per-task calls and fetch it once at session start to keep payloads small.
   */
  include_workspace_context?: boolean;
  /**
   * CTX-02: default true. memory_summary rarely changes mid-session — omit on
   * per-task calls and fetch it once at session start.
   */
  include_memory_summary?: boolean;
  /** CTX-02: cap on returned agent_events. Default 20, max 20. */
  events_limit?: number;
  /** FILE-06: default false. Load task attachments (metadata + signed URLs) when true. */
  include_attachments?: boolean;
  /**
   * Default false (2026-12-10). Релевантные фрагменты документов доски — самый
   * дорогой блок ответа: внешний запрос embeddings + RPC match_doc_chunks + до
   * 10 чанков. Агент запрашивает явно, когда ему нужны документы.
   */
  include_docs?: boolean;
}

export interface SubgraphEdge {
  from_task_id: string;
  to_task_id: string;
  relation_type: 'blocks' | 'spawned_from' | 'mentions';
  weight: number; // 1.0 | 0.8 | 0.3
  depth: 1 | 2;
}

export interface GetTaskContextResult {
  task: {
    id: string;
    full_id: string;
    task_number: number;
    title: string;
    description: string | null;
    column: string;
    priority: string | null;
    assigned_to: string | null;
    reviewer_id: string | null;
    is_blocked: boolean;
    is_inbox: boolean;
    needs_human: boolean;
    escalation_reason: string | null;
    deadline: string | null;
    version: number;
    metadata: Record<string, unknown>;
    moved_to_column_at: string | null;
    ai_hint: string | null;
    hint_sources: Array<Record<string, unknown>>;
    enriched_at: string | null;
  };
  column_history: Array<{
    from_column: string | null;
    to_column: string;
    moved_by: string | null;
    moved_at: string;
  }>;
  agent_events: Array<{
    tool: string;
    agent_name: string;
    summary: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }>;
  memory_summary: string | null;
  workspace_context: string | null;
  relevant_docs: Array<{
    filename: string;
    section: string;
    content: string;
    similarity: number;
  }> | null;
  /** FILE-06: attachments (metadata + signed URL), null when include_attachments=false */
  attachments: Array<{
    id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    url: string | null;
    created_at: string;
  }> | null;
  subgraph: SubgraphEdge[] | null;
}

// ============================================================================
// get_task_comments (FILE-08)
// ============================================================================

export interface GetTaskCommentsParams extends DomainContext {
  task_id: string;
  /** keyset-пагинация фида (ниже курсора) */
  cursor_created?: string;
  cursor_id?: string;
  /** default 30, max 100 */
  limit?: number;
}

export interface GetTaskCommentsResult {
  items: Array<{
    item_id: string;
    kind: 'comment' | 'status' | 'agent';
    author_id: string | null;
    author_name: string;
    author_type: 'human' | 'agent' | 'system';
    body: string | null;
    created_at: string;
    edited_at: string | null;
    payload: Record<string, unknown> | null;
  }>;
}

// ============================================================================
// handoff_task (§4.8)
// ============================================================================

export interface HandoffTaskParams extends DomainContext {
  task_id: string;
  target_agent: string;
  handoff_notes: string; // required, max 1000
  move_to_column?: string;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface HandoffTaskResult {
  task_id: string;
  handed_off_to: string;
  new_column: string | null;
  version: number;
}

// ============================================================================
// undo (§4.9)
// ============================================================================

export interface UndoParams extends DomainContext {
  event_id: string;
}

export interface UndoResult {
  restored: boolean;
}

// ============================================================================
// delete_task — необратимое удаление задачи агентом
// ============================================================================

export interface DeleteTaskParams extends DomainContext {
  task_id: string;
  /** REQUIRED (INV-09): оптимистичная блокировка — нельзя удалить то, что человек уже поправил. */
  version: number;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface DeleteTaskResult {
  task_id: string;
  /** Подзадачи, унесённые каскадом вместе с родителем. */
  deleted_subtask_ids: string[];
  /** Связи задачи, удалённые явно. */
  deleted_relation_ids: string[];
  deleted_at: string;
}

// ============================================================================
// add_relation / remove_relation — явные связи «blocks» (RPC 097)
// ============================================================================

/**
 * `blocked_by` — related_task_id блокирует task_id (task_id ждёт related).
 * `blocks`     — task_id блокирует related_task_id.
 */
export type RelationDirection = 'blocked_by' | 'blocks';

export interface RelationParams extends DomainContext {
  task_id: string;
  related_task_id: string;
  direction: RelationDirection;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

/** Зависимая задача (to_task_id): её is_blocked и version меняет связь. */
export interface RelationAffectedTask {
  id: string;
  is_blocked: boolean;
  version: number;
}

export interface AddRelationResult {
  relation_id: string;
  /** Повторный вызов с той же парой: связь уже была, мутации не было. */
  already_exists: boolean;
  affected_task: RelationAffectedTask | null;
}

export interface RemoveRelationResult {
  relation_id: string | null;
  /** Связи уже не было: повторный вызов безопасен, мутации не было. */
  already_removed: boolean;
  affected_task: RelationAffectedTask | null;
}

// ============================================================================
// add_comment — комментарий агента в ленту задачи (task_comments, миг. 076)
// ============================================================================

export interface AddCommentParams extends DomainContext {
  task_id: string;
  /** 1..2000 символов (CHECK task_comments_body_check). */
  body: string;
  /** Валидация и предпросмотр без записи. */
  dry_run?: boolean;
}

export interface AddCommentResult {
  comment: {
    id: string;
    task_id: string;
    author_name: string;
    author_type: 'agent';
    body: string;
    created_at: string;
  };
}

// ============================================================================
// get_agent_status — read-only снимок дневной квоты мутаций
// ============================================================================

export interface GetAgentStatusParams extends DomainContext {}

export interface GetAgentStatusResult {
  agent_name: string;
  /** Два независимых дневных счётчика (миграция 160). */
  quota: {
    work: { used: number; max: number; remaining: number };
    board: { used: number; max: number; remaining: number };
    /** ISO 8601: полночь UTC — момент сброса счётчиков. */
    resets_at: string;
  };
  /** Инструменты, которые расходуют дневную квоту (списки RPC check_and_decrement_quota). */
  counted_tools: { work: string[]; board: string[] };
}

// ============================================================================
// attach_task_file — вложение md/csv/txt агентом в задачу (ONIT-112)
// ============================================================================

export interface AttachTaskFileParams extends DomainContext {
  task_id: string;
  filename: string;
  content: string;
}

export interface AttachTaskFileResult {
  attachment: {
    id: string;
    task_id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    source: 'mcp';
    author_type: 'agent';
    created_at: string;
  };
}

// ============================================================================
// update_doc_section — аккуратное дописывание знаний в документ KB (ONIT-113)
// ============================================================================

export interface UpdateDocSectionParams extends DomainContext {
  /** UUID документа. Не передаётся только для bootstrap history.md при 0 документов. */
  document_id?: string | null;
  heading: string;
  mode: 'append' | 'replace';
  content: string;
  /** SHA-256 текущего содержимого из get_doc (обязателен при update). */
  expected_checksum?: string;
}

export interface UpdateDocSectionResult {
  document_id: string;
  heading: string;
  mode: 'append' | 'replace';
  changed: boolean;
  chars_added: number;
  doc_bytes: number;
  section_chars: number;
  checksum: string;
  status: 'processing' | 'ready';
  created_document: boolean;
  warnings: string[];
}