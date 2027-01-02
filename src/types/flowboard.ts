/**
 * FlowBoard TypeScript interfaces.
 * 
 * These types define the contracts between the frontend FlowBoard component
 * and the backend API routes / Edge Functions.
 * 
 * Based on: docs/onitask_flow_.md §9–10, §19–22
 */

// ─── Sprint ──────────────────────────────────────────────────────────────────

export interface SprintInfo {
  /** Sprint UUID */
  id: string;
  /** Display name, e.g. "Sprint 3 — Auth & MCP" */
  name: string;
  /** Short topic label */
  topic: string;
  /** Start date ISO string or display string */
  startDate: string;
  /** End date ISO string or display string */
  endDate: string;
  /** Days elapsed since sprint start */
  daysElapsed: number;
  /** Total sprint duration in days */
  totalDays: number;
  /** Progress percentage 0–100 */
  progress: number;
  /** Completed story points */
  doneSP: number;
  /** Total story points planned */
  totalSP: number;
  /** Tasks currently in in_progress column assigned to this sprint */
  inProgress: number;
  /** Tasks currently in review column assigned to this sprint */
  onReview: number;
  /** Whether the sprint is active */
  isActive: boolean;
  /** IDs of tasks assigned to this sprint (for edit sheet pre-selection) */
  taskIds?: string[];
  /** Number of assigned tasks currently in done */
  doneTasks?: number;
}

// ─── Task Status Cards ───────────────────────────────────────────────────────

export interface TaskStatusData {
  /** Unique status identifier */
  id: string;
  /** Status label: "Активные", "В очереди", "На проверке", "Сделано" */
  label: string;
  /** Number of tasks in this status */
  count: number;
  /** Number of filled shape indicators */
  shapes: number;
  /** Maximum number of shape indicators */
  maxShapes: number;
  /** CSS color token or hex for shape fill */
  color: string;
}

// ─── Agent Card ──────────────────────────────────────────────────────────────

export interface AgentCardData {
  /** Agent UUID */
  id: string;
  /** Agent name */
  name: string;
  /** Cognitive weight (0–3 scale) */
  cognitiveWeight: number;
  /** Story points per day velocity */
  spPerDay: number;
  /** Trend direction indicator */
  trendUp: boolean;
  /** Active days count */
  activeDays: number;
  /** Role label */
  roleLabel: string;
  /** Preset access role in workspace: owner/admin/member (null for agents) */
  role?: string | null;
  /** Custom role title (должность), e.g. "Маркетолог" */
  roleTitle?: string | null;
  /** Whether agent is overloaded */
  overloaded?: boolean;
  /** List of active task references */
  tasks: string[];
  /** Server-calculated velocity window in days */
  velocityWindowDays?: number;
  /** Unique tasks returned from review to in_progress in the velocity window */
  reworkCount?: number;
  /** Rework rate relative to completed tasks in the velocity window */
  reworkRate?: number;
  /** Completed tasks in the configured velocity window (agent status) */
  completedTaskCount?: number;
  /** Tasks per day over the configured velocity window (agent status) */
  throughput?: number;
  /** Pending escalation count (agent status) */
  pendingEscalations?: number;
  /** Whether the agent has an incoming handoff */
  hasIncomingHandoff?: boolean;
  /** Number of incoming handoffs */
  handoffCount?: number;
  /** Human-readable interpretation of current agent health */
  interpretationHint?: string;
}

// ─── Worker Card ─────────────────────────────────────────────────────────────

export interface WorkerCardData {
  /** Worker UUID */
  id: string;
  /** Display name */
  displayName: string;
  /** Optional avatar URL */
  avatarUrl?: string;
  /** Cognitive weight (0–3 scale) */
  cognitiveWeight: number;
  /** Story points per day velocity */
  spPerDay: number;
  /** Trend direction indicator */
  trendUp: boolean;
  /** Active days count */
  activeDays: number;
  /** Role label, e.g. "Администратор доски · Маркетолог" */
  roleLabel: string;
  /** Preset access role in workspace: owner/admin/member (null for agents) */
  role?: string | null;
  /** Custom role title (должность), e.g. "Маркетолог" */
  roleTitle?: string | null;
  /** Whether worker is overloaded */
  overloaded?: boolean;
  /** List of active task references */
  tasks: string[];
  /** Worker type: human or AI agent */
  type: 'human' | 'agent';
  /** Ключ пользовательского статуса (work | meeting | vacation | sick | away | dnd) */
  userStatus?: string | null;
  /** Server-calculated velocity window in days */
  velocityWindowDays?: number;
  /** Unique tasks returned from review to in_progress in the velocity window */
  reworkCount?: number;
  /** Rework rate relative to completed tasks in the velocity window */
  reworkRate?: number;
  /** Completed tasks in the configured velocity window */
  completedTaskCount?: number;
}

// ─── Flow Board Props ────────────────────────────────────────────────────────

export interface FlowBoardProps {
  /** Page title override */
  title?: string;
  /** Current date display */
  currentDate?: string;
  /** Whether sprints are enabled for this workspace */
  sprintEnabled?: boolean;
  /** Active sprint info */
  sprint?: SprintInfo;
  /** Task status cards */
  taskStatuses: TaskStatusData[];
  /** Team members (humans + agents) */
  workers: WorkerCardData[];
  /** Loading state */
  loading?: boolean;
  /** Error message */
  error?: string | null;
  /** Callback for add colleague button */
  onAddWorker?: () => void;
  /** Callback for add agent button */
  onAddAgent?: () => void;
  /** Callback for refreshing data */
  onRefresh?: () => void;
}

// ─── API Response Types ──────────────────────────────────────────────────────

/** Response from POST /api/flow/metrics — server-side Flow Board read model */
export interface EvaluationConfig {
  storyPointsEnabled: boolean;
  cognitiveWeightEnabled: boolean;
  storyPointValues: number[];
  hoursPerSp: Record<string, string>;
}

export interface FlowMetricsResponse {
  /** UI/backend feature contract derived from workspace settings. */
  evaluation: EvaluationConfig;
  /** Whether sprint is enabled for this workspace */
  sprintEnabled: boolean;
  /** Sprint information */
  sprint: SprintInfo | null;
  /** Column health WIP data */
  columns: ColumnHealthData[];
  /** Worker load data */
  workers: WorkerMetricData[];
  /** Alerts / anomalies */
  alerts: AlertData[];
  /** Cache timestamp */
  cached_at: string;
  /** Cache TTL configuration */
  cache_ttl: {
    columns: number;
    workers: number;
    alerts: number;
  };
  /** Local Risk Pulse for the current workspace */
  risk: {
    people: number;
    processes: number;
    escalations: number;
  };
  /** Server-side detail for Risk Pulse drill-downs */
  riskBreakdown: {
    people: Array<{
      worker_id: string;
      display_name: string;
      cognitive_load: number;
    }>;
    processes: {
      reviewBacklog: Array<{
        reviewer_id: string;
        reviewer_name: string | null;
        review_count: number;
        workspace_id: string;
      }>;
      stuck: Array<{
        id: string;
        title: string;
        column: string;
        assigned_to: string | null;
        assignee_name: string | null;
        hours_stuck: number | string | null;
        workspace_id: string;
      }>;
      orphanBlockers: Array<{
        id: string;
        title: string;
        column: string;
        assigned_to: string | null;
        assignee_name: string | null;
        hours_blocked: number | string | null;
        workspace_id: string;
      }>;
    };
    escalations: Array<{
      id: string;
      title: string;
      escalation_reason: string | null;
      workspace_id: string;
      assigned_agent: string | null;
      hours_pending: number | string | null;
    }>;
  };
}

/** Column health WIP data */
export interface ColumnHealthData {
  /** Column name: backlog, in_progress, review, done */
  name: string;
  /** Current WIP count */
  wip_current: number;
  /** WIP limit (null for done) */
  wip_limit: number | null;
  /** Health status: green, yellow, red */
  health: 'green' | 'yellow' | 'red';
  /** Average cycle time in hours */
  avg_cycle_time_hours: number | null;
}

/** Worker metric data */
export interface WorkerMetricData {
  /** Worker UUID (references workers.id) */
  id: string;
  /** Worker display name */
  display_name: string;
  /** Worker type: human or agent */
  type: 'human' | 'agent';
  /** Preset access role: owner/admin/member/viewer (null for agents) */
  role: string | null;
  /** Custom role title (должность), e.g. "Маркетолог" */
  role_title: string | null;
  /** Cognitive load (0–3 scale) */
  cognitive_load: number;
  /** Overload threshold */
  overload_threshold: number;
  /** Status: ok, overloaded */
  status: 'ok' | 'overloaded';
  /** Пользовательский статус участника (profiles.status); null — без статуса */
  user_status?: string | null;
  /** Throughput for agents (tasks/day) */
  throughput?: number;
  /** Pending escalations count for agents */
  pending_escalations?: number;
  /** Number of incoming handoffs currently assigned to the agent */
  handoff_count?: number;
  /** Human-readable interpretation of current agent health */
  interpretation_hint?: string;
  /** Story points completed per day over the configured velocity window */
  sp_per_day?: number;
  /** Configured velocity window in days */
  velocity_window_days?: number;
  /** Completed story points inside the velocity window */
  completed_story_points?: number;
  /** Unique tasks returned from review to in_progress in the velocity window */
  rework_count?: number;
  /** Rework rate relative to completed tasks in the velocity window */
  rework_rate?: number;
  /** Completed tasks in the velocity window */
  completed_task_count?: number;
}

/** Alert / anomaly data */
export interface AlertData {
  /** Alert type: overloaded_member, bottleneck, stuck_in_column, etc. */
  type: string;
  /** Severity: low, medium, high */
  severity: 'low' | 'medium' | 'high';
  /** Alert message */
  message: string;
  /** Optional column name (for bottleneck alerts) */
  column?: string;
  /** Optional task ID (for stuck_in_column alerts) */
  task_id?: string;
  /** Optional stuck duration in hours */
  stuck_since_hours?: number;
}

// ─── Task Types ──────────────────────────────────────────────────────────────

/**
 * Источник AI-подсказки (ai_hint v2): related_task, comment или legacy doc-чанк.
 * Старый doc-shape без kind остаётся читаемым как doc_chunk.
 */
export type TaskHintSource =
  | {
      kind: 'related_task';
      task_id: string;
      full_id: string;
      title: string;
      similarity?: number;
      origin?: 'semantic' | 'lexical';
    }
  | {
      kind: 'comment';
      comment_id?: string;
      created_at?: string;
      author_type?: string;
      source?: string;
    }
  | {
      kind?: 'doc_chunk';
      document_id: string;
      chunk_id?: string;
      filename: string;
      title?: string | null;
      section?: string | null;
      score?: number;
    };

/** Task entity from tasks table */
export interface TaskEntity {
  /** Task UUID */
  id: string;
  /** Full task ID, e.g. "ALPHA-45" */
  full_id: string;
  /** Workspace prefix, e.g. "ALPHA" */
  workspace_prefix: string;
  /** Workspace display name, e.g. "Alpha Project" */
  workspace_name?: string;
  /** Task number within workspace */
  task_number: number;
  /** Title */
  title: string;
  /** Description */
  description: string | null;
  /** Tags array */
  tags: string[];
  /** AI-generated hint */
  ai_hint: string | null;
  /** Детерминированные источники AI-подсказки (документы/секции) */
  hint_sources?: TaskHintSource[];
  /** Column: backlog, in_progress, review, done */
  column: string;
  /** Priority: low, medium, high, critical */
  priority: string;
  /** Deadline ISO string or null */
  deadline: string | null;
  /** Deadline urgency level */
  deadline_urgency: string | null;
  /** Whether task is an inbox draft */
  is_inbox: boolean;
  /** Whether task is blocked */
  is_blocked: boolean;
  /** ONIT-92: задача назначена на pull-агента, который её ещё не забрал */
  waits_for_agent?: boolean;
  /** Whether task needs human intervention */
  needs_human: boolean;
  /** Escalation reason */
  escalation_reason: string | null;
  /** Assigned worker UUID */
  assigned_to: string | null;
  /** Reviewer worker UUID */
  reviewer_id: string | null;
  /** Handoff target worker UUID */
  handoff_to: string | null;
  /** Handoff notes */
  handoff_notes: string | null;
  /** SUB-01: parent task UUID, если это подзадача */
  parent_task_id: string | null;
  /** SUB-01: порядковый номер подзадачи внутри родителя (1..10) */
  subtask_index: number | null;
  /** Sprint UUID */
  sprint_id: string | null;
  /** Story points */
  story_points: number | null;
  /** Cognitive weight (0-3) */
  cognitive_weight: number;
  /** Raw natural language input */
  raw_input: string | null;
  /** Clarity score (0-1) */
  clarity_score: number | null;
  /** Complexity (1-3) */
  complexity: number | null;
  /** Enrichment strategy */
  enrichment_strategy: string | null;
  /** Version for optimistic locking */
  version: number;
  /** Drag position within column */
  position: number;
  /** Source of task creation */
  source: string | null;
  /** Additional metadata JSON */
  metadata: Record<string, unknown>;
  /** Created at ISO string */
  created_at: string;
  /** Updated at ISO string */
  updated_at: string;
  /** Moved to current column at ISO string */
  moved_to_column_at: string | null;
  /** Creator worker UUID (постановщик задачи) */
  created_by: string | null;
  /** Creator worker display name */
  created_by_name?: string;
  /** Assigned worker display name */
  assigned_to_name?: string;
}

/** Request body for PATCH /api/tasks/:id */
export interface PatchTaskRequest {
  /** New column value */
  column?: string;
  /** New assignee UUID */
  assigned_to?: string | null;
  /** New reviewer UUID */
  reviewer_id?: string | null;
  /** New priority */
  priority?: string;
  /** New story points */
  story_points?: number | null;
  /** New cognitive weight */
  cognitive_weight?: number;
  /** New deadline */
  deadline?: string | null;
  /** New title */
  title?: string;
  /** New description */
  description?: string | null;
  /** New tags */
  tags?: string[];
  /** Expected version for atomic CAS (409 version_conflict on mismatch) */
  expected_version?: number;
  /** Whether to clear is_blocked flag */
  clear_blocked?: boolean;
  /** New position for drag-and-drop ordering */
  position?: number;
  /** New metadata JSON */
  metadata?: Record<string, unknown>;
}

/** Response from PATCH /api/tasks/:id */
export interface PatchTaskResponse {
  /** Updated task, or null when the request failed (e.g. 409 conflict) */
  task: TaskEntity | null;
  /** IDs of unblocked tasks (from cascade_unblock) */
  unblocked_ids?: string[];
  /** Human-readable request error (including 409 version conflict) */
  error?: string;
  /** Machine-readable error code: 'version_conflict' on 409 */
  code?: string;
  /** Actual task version returned with 409 — allows retry after refetch */
  current_version?: number;
}

// ─── Task Attachments ────────────────────────────────────────────────────────

/**
 * Attachment data returned from /api/tasks/[id]/attachments
 * (общий контракт для GET и POST-ответов).
 *
 * Поля `author_type` и `source` присутствуют в GET-ответе, но могут
 * отсутствовать в POST-ответе (например, при загрузке из TWA сразу
 * после создания записи) — поэтому они optional.
 */
export interface TaskAttachmentData {
  /** Attachment UUID */
  id: string;
  /** File name */
  filename: string;
  /** MIME type */
  mime_type: string;
  /** Size in bytes */
  size_bytes: number;
  /** Created at ISO string */
  created_at: string;
  /** Author type — присутствует в GET-ответе, может отсутствовать в POST-ответе */
  author_type?: 'human' | 'agent';
  /** Source — присутствует в GET-ответе, может отсутствовать в POST-ответе */
  source?: 'telegram' | 'twa' | 'mcp' | 'bot_notif';
}

/** GET /api/tasks/[id]/attachments response */
export interface GetTaskAttachmentsResponse {
  success: boolean;
  attachments: TaskAttachmentData[];
}

/** POST /api/tasks/[id]/attachments response */
export interface UploadTaskAttachmentsResponse {
  success: boolean;
  attachments: Array<{
    id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    url: string | null;
    created_at: string;
  }>;
}

export interface TaskSubmissionLink {
  label: string;
  url: string;
}

/** GET /api/tasks/[id]/submissions — последняя сдача (префилл review→done). */
export interface LatestTaskSubmission {
  id: string;
  body_text: string;
  links: TaskSubmissionLink[];
  target_column: 'review' | 'done';
  status: 'submitted' | 'accepted';
  accepted_by: string | null;
  accepted_at: string | null;
  created_at: string;
  files_count: number;
}

/** SUBMIT-01: POST /api/tasks/[id]/submit — запрос на сдачу. */
export interface SubmitTaskRequest {
  target_column: 'review' | 'done';
  body_text: string;
  links: TaskSubmissionLink[];
  attachment_ids: string[];
  expected_version?: number;
  edited?: boolean;
}

/** POST /api/tasks/[id]/submit — ответ (task обогащён, как в PATCH). */
export interface SubmitTaskResponse {
  task: TaskEntity;
  submission_id: string | null;
  reused: boolean;
}

/** REV-01: POST /api/tasks/[id]/review — запрос решения ревьюера. */
export interface ReviewActionRequest {
  action: 'approve' | 'fix';
  /** Требуется для fix */
  reason?: string;
  /** Optimistic-lock: ожидаемая версия задачи (INV-09) */
  expected_version?: number;
}

/** REV-01: ответ POST /api/tasks/[id]/review (task обогащён, как в PATCH). */
export interface ReviewActionResponse {
  task: TaskEntity;
  /** Колонка после решения: 'done' (approve) | 'in_progress' (fix) */
  new_column: 'done' | 'in_progress';
}

/** DELETE /api/tasks/[id]/attachments/[attachmentId] response */
export interface DeleteTaskAttachmentResponse {
  success: boolean;
  error?: string;
}
