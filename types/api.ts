// Request / Response типы для Route Handlers
// Centralized API types for all Next.js API routes

import type { TaskLaunchTab } from '../src/lib/taskLaunch';

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  pagination: {
    page: number;
    limit: number;
    total: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

// Task API types
export interface CreateTaskRequest {
  title: string;
  description?: string;
  workspace_id: string;
  assigned_to?: string;
  due_date?: string;
}

export interface UpdateTaskRequest {
  title?: string;
  description?: string;
  status?: string;
  assigned_to?: string;
  due_date?: string;
}

export interface TaskResponse {
  id: string;
  title: string;
  description: string;
  status: string;
  workspace_id: string;
  assigned_to: string | null;
  due_date: string | null;
  created_at: string;
  updated_at: string;
}

// Workspace API types
export interface CreateWorkspaceRequest {
  name: string;
  slug: string;
  task_prefix: string;
}

export interface WorkspaceResponse {
  id: string;
  name: string;
  slug: string;
  task_prefix: string;
  created_at: string;
}

// Init API types (INV-16: find-or-create only)
export interface InitWorkerResponse {
  id: string;
  display_name: string;
  workspace_id: string;
  role: string | null;
}

export interface WorkspacePreview {
  id: string;
  name: string;
  slug: string;
  task_prefix: string;
  role: string | null;
}

export interface InitResponse {
  worker: InitWorkerResponse;
  /** UUID of the user's profile (profiles.id = auth.users.id) */
  profile_id: string;
  workspaces: WorkspacePreview[];
  is_new_user: boolean;
  /** UUID of the user's most recently selected workspace/board (null = never selected) */
  last_active_workspace_id: string | null;
  launch_context?: {
    kind: 'task';
    task_id: string;
    workspace_id: string;
    workspace_slug: string;
    full_id: string;
    tab: TaskLaunchTab;
    /** SUB-01: подзадача, ради которой открыли карточку task_id (родителя). */
    subtask_id?: string;
  } | {
    kind: 'flow';
    workspace_id: string;
    workspace_slug: string;
  } | {
    /** Calendar screen: where the user connects their calendar. */
    kind: 'calendar';
    workspace_id: string | null;
  } | {
    /** Calendar event created via the bot. Belongs to the profile, not a board. */
    kind: 'event';
    event_id: string;
    /** Board to open next to the event (calendar is profile-scoped). */
    workspace_id: string | null;
  };
  launch_error?: 'task_not_found' | 'task_forbidden';
}

export interface InitRequest {
  init_data: string;
  start_param?: string; // WS-06: referral code from Telegram Mini App deep link
}

// ============================================================================
// Invite API types (WS-06)
// ============================================================================

export interface InviteGenerateResponse {
  url: string; // t.me/{botUsername}/Onitask?startapp={code}
  code: string;
  created_at: string;
}

export interface InviteCurrentResponse {
  code: string;
  created_at: string;
  created_by: string;
}

export interface InviteErrorResponse {
  error: 'no_active_invite' | 'workspace_not_found' | 'not_authorized';
}
