export type EscalationReason =
  | 'insufficient_context'
  | 'conflicting_requirements'
  | 'blocked_by'
  | 'out_of_scope'
  | 'max_attempts'
  | 'unsupported_task'
  | (string & {})
  | null;

export interface EscalationQueueItem {
  id: string;
  workspace_id: string;
  workspace_name: string;
  full_id: string;
  title: string;
  agent_name: string | null;
  reason: EscalationReason;
  reason_label: string;
  summary: string;
  suggested_action: string | null;
  nack_reason: string | null;
  nack_detail: string | null;
  moved_to_column_at: string | null;
  hours_pending: number;
  column: string;
  is_blocked: boolean;
  can_retry: boolean;
}

export interface EscalationsResponse {
  items: EscalationQueueItem[];
}

export interface RetryEscalationResponse {
  success: true;
  task_id: string;
  needs_human: false;
  escalation_reason: null;
  is_blocked: boolean;
  version: number;
  updated_at: string;
  retry_started: boolean;
  dispatch_created: boolean;
  /** ONIT-84: ответ человека сохранён комментарием и в metadata задачи. */
  answer_saved?: boolean;
  already_resolved: boolean;
}

export interface HandoffEscalationResponse {
  success: true;
  task_id: string;
  assigned_to: string;
  assigned_to_name: string | null;
  needs_human: false;
  escalation_reason: null;
  version: number;
  updated_at: string;
  dispatch_cancelled: number;
  already_resolved: boolean;
}

export interface HandoffTarget {
  id: string;
  display_name: string | null;
  role_title: string | null;
}

export type CheckpointDecisionAction = 'continue' | 'accept' | 'return' | 'stop';

export interface CheckpointAttachment {
  filename: string;
  mime_type?: string | null;
  size_bytes?: number | null;
}

export interface CheckpointDetails {
  summary: string;
  report: string | null;
  remaining_steps: string[];
  next_action: string | null;
  attachments: CheckpointAttachment[];
  created_at: string | null;
}

export interface CheckpointDetailsResponse {
  success: true;
  task_id: string;
  checkpoint: CheckpointDetails;
}

export interface CheckpointDecisionResponse {
  success: true;
  task_id: string;
  action: CheckpointDecisionAction;
  task_status: string;
  needs_human: false;
  escalation_reason: null;
  version: number;
  dispatch_created?: boolean;
  dispatch_cancelled?: number;
  comment_saved?: boolean;
  already_resolved: boolean;
}

export interface UnblockTaskResponse {
  success: true;
  task_id: string;
  version: number;
  dispatch_created: boolean;
  already_resolved: boolean;
}
