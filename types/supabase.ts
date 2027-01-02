export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  public: {
    Tables: {
      agent_connectors: {
        Row: {
          agent_name: string
          auth_scheme: string
          autonomy: string
          base_url: string
          checkpoint_policy: string[]
          created_at: string
          created_by: string | null
          id: string
          is_active: boolean
          is_paused: boolean
          kind: string
          limits: NonNullable<Json>
          mcp_allowlist: NonNullable<Json>
          model: string | null
          provider_version: string | null
          response_schema: NonNullable<Json>
          revoked_at: string | null
          secret_hint: string | null
          secret_ref: string | null
          skills: NonNullable<Json>
          supports_tools: boolean | null
          updated_at: string
          worker_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          auth_scheme?: string
          autonomy?: string
          base_url: string
          checkpoint_policy?: string[]
          created_at?: string
          created_by?: string | null
          id?: string
          is_active?: boolean
          is_paused?: boolean
          kind?: string
          limits?: NonNullable<Json>
          mcp_allowlist?: NonNullable<Json>
          model?: string | null
          provider_version?: string | null
          response_schema?: NonNullable<Json>
          revoked_at?: string | null
          secret_hint?: string | null
          secret_ref?: string | null
          skills?: NonNullable<Json>
          supports_tools?: boolean | null
          updated_at?: string
          worker_id?: string | null
          workspace_id: string
        }
        Update: {
          agent_name?: string
          auth_scheme?: string
          autonomy?: string
          base_url?: string
          checkpoint_policy?: string[]
          created_at?: string
          created_by?: string | null
          id?: string
          is_active?: boolean
          is_paused?: boolean
          kind?: string
          limits?: NonNullable<Json>
          mcp_allowlist?: NonNullable<Json>
          model?: string | null
          provider_version?: string | null
          response_schema?: NonNullable<Json>
          revoked_at?: string | null
          secret_hint?: string | null
          secret_ref?: string | null
          skills?: NonNullable<Json>
          supports_tools?: boolean | null
          updated_at?: string
          worker_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_connectors_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_connectors_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_connectors_worker_id_fkey"
            columns: ["worker_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_connectors_worker_id_fkey"
            columns: ["worker_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_connectors_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      agent_events: {
        Row: {
          agent_name: string
          created_at: string
          id: string
          is_undone: boolean
          metadata: NonNullable<Json>
          state_before: Json | null
          summary: string | null
          task_id: string | null
          tool: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          created_at?: string
          id?: string
          is_undone?: boolean
          metadata?: NonNullable<Json>
          state_before?: Json | null
          summary?: string | null
          task_id?: string | null
          tool: string
          workspace_id: string
        }
        Update: {
          agent_name?: string
          created_at?: string
          id?: string
          is_undone?: boolean
          metadata?: NonNullable<Json>
          state_before?: Json | null
          summary?: string | null
          task_id?: string | null
          tool?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      agent_memory: {
        Row: {
          created_at: string
          embedding: string | null
          id: string
          period_end: string | null
          period_start: string | null
          summary_text: string | null
          task_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          embedding?: string | null
          id?: string
          period_end?: string | null
          period_start?: string | null
          summary_text?: string | null
          task_id?: string | null
          workspace_id: string
        }
        Update: {
          created_at?: string
          embedding?: string | null
          id?: string
          period_end?: string | null
          period_start?: string | null
          summary_text?: string | null
          task_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_memory_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_memory_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      agent_runs: {
        Row: {
          attempt: number
          connector_id: string
          error_code: string | null
          error_text: string | null
          execution_id: string
          finished_at: string | null
          id: string
          next_poll_at: string | null
          provider_run_id: string | null
          request_digest: NonNullable<Json>
          response_digest: Json | null
          runtime_id: string
          started_at: string
          status: string
          task_id: string
          updated_at: string
          usage: Json | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          attempt?: number
          connector_id: string
          error_code?: string | null
          error_text?: string | null
          execution_id: string
          finished_at?: string | null
          id?: string
          next_poll_at?: string | null
          provider_run_id?: string | null
          request_digest?: NonNullable<Json>
          response_digest?: Json | null
          runtime_id: string
          started_at?: string
          status?: string
          task_id: string
          updated_at?: string
          usage?: Json | null
          workspace_id: string
        }
        Update: {
          attempt?: number
          connector_id?: string
          error_code?: string | null
          error_text?: string | null
          execution_id?: string
          finished_at?: string | null
          id?: string
          next_poll_at?: string | null
          provider_run_id?: string | null
          request_digest?: NonNullable<Json>
          response_digest?: Json | null
          runtime_id?: string
          started_at?: string
          status?: string
          task_id?: string
          updated_at?: string
          usage?: Json | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_runs_connector_id_fkey"
            columns: ["connector_id"]
            isOneToOne: false
            referencedRelation: "agent_connectors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_execution_id_fkey"
            columns: ["execution_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["execution_id"]
          },
          {
            foreignKeyName: "agent_runs_execution_id_fkey"
            columns: ["execution_id"]
            isOneToOne: false
            referencedRelation: "task_executions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_runs_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      agent_tool_usage: {
        Row: {
          agent_name: string
          created_at: string
          duration_ms: number | null
          id: string
          tool: string
          transport: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          created_at?: string
          duration_ms?: number | null
          id?: string
          tool: string
          transport: string
          workspace_id: string
        }
        Update: {
          agent_name?: string
          created_at?: string
          duration_ms?: number | null
          id?: string
          tool?: string
          transport?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_tool_usage_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      assistant_messages: {
        Row: {
          chat_id: number
          content: string
          created_at: string
          id: string
          metadata: NonNullable<Json>
          role: string
          telegram_message_id: number | null
          telegram_user_id: number | null
          thread_id: string
          worker_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          chat_id: number
          content: string
          created_at?: string
          id?: string
          metadata?: NonNullable<Json>
          role: string
          telegram_message_id?: number | null
          telegram_user_id?: number | null
          thread_id: string
          worker_id?: string | null
          workspace_id: string
        }
        Update: {
          chat_id?: number
          content?: string
          created_at?: string
          id?: string
          metadata?: NonNullable<Json>
          role?: string
          telegram_message_id?: number | null
          telegram_user_id?: number | null
          thread_id?: string
          worker_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "assistant_messages_thread_id_fkey"
            columns: ["thread_id"]
            isOneToOne: false
            referencedRelation: "assistant_threads"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_messages_worker_id_fkey"
            columns: ["worker_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_messages_worker_id_fkey"
            columns: ["worker_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_messages_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      assistant_pending_deletions: {
        Row: {
          chat_id: number
          created_at: string
          error: string | null
          expires_at: string
          id: string
          message_thread_id: number | null
          question_id: string | null
          requester_telegram_user_id: number
          requester_worker_id: string
          resolved_at: string | null
          status: string
          task_full_id: string | null
          task_id: string | null
          task_title: string | null
          task_version: number
          thread_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          chat_id: number
          created_at?: string
          error?: string | null
          expires_at?: string
          id?: string
          message_thread_id?: number | null
          question_id?: string | null
          requester_telegram_user_id: number
          requester_worker_id: string
          resolved_at?: string | null
          status?: string
          task_full_id?: string | null
          task_id?: string | null
          task_title?: string | null
          task_version: number
          thread_id?: string | null
          workspace_id: string
        }
        Update: {
          chat_id?: number
          created_at?: string
          error?: string | null
          expires_at?: string
          id?: string
          message_thread_id?: number | null
          question_id?: string | null
          requester_telegram_user_id?: number
          requester_worker_id?: string
          resolved_at?: string | null
          status?: string
          task_full_id?: string | null
          task_id?: string | null
          task_title?: string | null
          task_version?: number
          thread_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "assistant_pending_deletions_question_id_fkey"
            columns: ["question_id"]
            isOneToOne: false
            referencedRelation: "assistant_questions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_requester_worker_id_fkey"
            columns: ["requester_worker_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_requester_worker_id_fkey"
            columns: ["requester_worker_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_thread_id_fkey"
            columns: ["thread_id"]
            isOneToOne: false
            referencedRelation: "assistant_threads"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_pending_deletions_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      assistant_questions: {
        Row: {
          access_mode: string
          answer_message_id: number | null
          attempts: number
          audience: string
          chat_id: number
          connector_id: string
          created_at: string
          error: string | null
          files_enabled: boolean
          finished_at: string | null
          id: string
          message_thread_id: number | null
          metadata: NonNullable<Json>
          policy: string
          question: string
          reply_to_message_id: number | null
          role: string
          started_at: string | null
          status: string
          telegram_update_id: number | null
          telegram_user_id: number
          thread_id: string | null
          web_enabled: boolean
          worker_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          access_mode?: string
          answer_message_id?: number | null
          attempts?: number
          audience: string
          chat_id: number
          connector_id: string
          created_at?: string
          error?: string | null
          files_enabled?: boolean
          finished_at?: string | null
          id?: string
          message_thread_id?: number | null
          metadata?: NonNullable<Json>
          policy: string
          question: string
          reply_to_message_id?: number | null
          role: string
          started_at?: string | null
          status?: string
          telegram_update_id?: number | null
          telegram_user_id: number
          thread_id?: string | null
          web_enabled?: boolean
          worker_id?: string | null
          workspace_id: string
        }
        Update: {
          access_mode?: string
          answer_message_id?: number | null
          attempts?: number
          audience?: string
          chat_id?: number
          connector_id?: string
          created_at?: string
          error?: string | null
          files_enabled?: boolean
          finished_at?: string | null
          id?: string
          message_thread_id?: number | null
          metadata?: NonNullable<Json>
          policy?: string
          question?: string
          reply_to_message_id?: number | null
          role?: string
          started_at?: string | null
          status?: string
          telegram_update_id?: number | null
          telegram_user_id?: number
          thread_id?: string | null
          web_enabled?: boolean
          worker_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "assistant_questions_connector_id_fkey"
            columns: ["connector_id"]
            isOneToOne: false
            referencedRelation: "agent_connectors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_questions_thread_id_fkey"
            columns: ["thread_id"]
            isOneToOne: false
            referencedRelation: "assistant_threads"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_questions_worker_id_fkey"
            columns: ["worker_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_questions_worker_id_fkey"
            columns: ["worker_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "assistant_questions_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      assistant_threads: {
        Row: {
          chat_id: number
          created_at: string
          id: string
          root_message_id: number | null
          telegram_thread_id: number | null
          updated_at: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          chat_id: number
          created_at?: string
          id?: string
          root_message_id?: number | null
          telegram_thread_id?: number | null
          updated_at?: string
          workspace_id: string
        }
        Update: {
          chat_id?: number
          created_at?: string
          id?: string
          root_message_id?: number | null
          telegram_thread_id?: number | null
          updated_at?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "assistant_threads_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      attention_item_state: {
        Row: {
          created_at: string
          id: string
          item_kind: string
          item_ref: string
          processed_at: string | null
          processed_by: string | null
          snoozed_until: string | null
          updated_at: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          item_kind: string
          item_ref: string
          processed_at?: string | null
          processed_by?: string | null
          snoozed_until?: string | null
          updated_at?: string
          workspace_id: string
        }
        Update: {
          created_at?: string
          id?: string
          item_kind?: string
          item_ref?: string
          processed_at?: string | null
          processed_by?: string | null
          snoozed_until?: string | null
          updated_at?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "attention_item_state_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      bot_attach_pending: {
        Row: {
          chat_id: number
          created_at: string
          expires_at: string
          file_meta: NonNullable<Json>
          id: string
          task_full_id: string | null
          telegram_user_id: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          chat_id: number
          created_at?: string
          expires_at?: string
          file_meta?: NonNullable<Json>
          id?: string
          task_full_id?: string | null
          telegram_user_id: number
          workspace_id: string
        }
        Update: {
          chat_id?: number
          created_at?: string
          expires_at?: string
          file_meta?: NonNullable<Json>
          id?: string
          task_full_id?: string | null
          telegram_user_id?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bot_attach_pending_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      bot_choice_pending: {
        Row: {
          card_message_id: number | null
          chat_id: number
          created_at: string
          expires_at: string
          id: string
          kind: string
          message_id: number | null
          source_worker_id: string | null
          target_worker_ids: string[]
          task_id: string | null
          telegram_user_id: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          card_message_id?: number | null
          chat_id: number
          created_at?: string
          expires_at?: string
          id?: string
          kind: string
          message_id?: number | null
          source_worker_id?: string | null
          target_worker_ids: string[]
          task_id?: string | null
          telegram_user_id: number
          workspace_id: string
        }
        Update: {
          card_message_id?: number | null
          chat_id?: number
          created_at?: string
          expires_at?: string
          id?: string
          kind?: string
          message_id?: number | null
          source_worker_id?: string | null
          target_worker_ids?: string[]
          task_id?: string | null
          telegram_user_id?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bot_choice_pending_source_worker_id_fkey"
            columns: ["source_worker_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_source_worker_id_fkey"
            columns: ["source_worker_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_choice_pending_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      bot_input_pending: {
        Row: {
          card_message_id: number | null
          chat_id: number
          created_at: string
          expires_at: string
          id: string
          kind: string
          prompt_message_id: number
          task_id: string
          telegram_user_id: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          card_message_id?: number | null
          chat_id: number
          created_at?: string
          expires_at?: string
          id?: string
          kind: string
          prompt_message_id: number
          task_id: string
          telegram_user_id: number
          workspace_id: string
        }
        Update: {
          card_message_id?: number | null
          chat_id?: number
          created_at?: string
          expires_at?: string
          id?: string
          kind?: string
          prompt_message_id?: number
          task_id?: string
          telegram_user_id?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_input_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_input_pending_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      bot_review_fix_pending: {
        Row: {
          card_message_id: number
          chat_id: number
          created_at: string
          expires_at: string
          id: string
          task_id: string
          telegram_user_id: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          card_message_id: number
          chat_id: number
          created_at?: string
          expires_at?: string
          id?: string
          task_id: string
          telegram_user_id: number
          workspace_id: string
        }
        Update: {
          card_message_id?: number
          chat_id?: number
          created_at?: string
          expires_at?: string
          id?: string
          task_id?: string
          telegram_user_id?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_review_fix_pending_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      bot_task_drafts: {
        Row: {
          chat_id: number
          created_at: string
          description: string | null
          expires_at: string
          id: string
          source: string
          title: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          chat_id: number
          created_at?: string
          description?: string | null
          expires_at?: string
          id?: string
          source?: string
          title: string
          user_id: string
        }
        Update: {
          chat_id?: number
          created_at?: string
          description?: string | null
          expires_at?: string
          id?: string
          source?: string
          title?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bot_task_drafts_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      bot_task_messages: {
        Row: {
          chat_id: number
          created_at: string
          id: string
          message_id: number
          task_id: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          chat_id: number
          created_at?: string
          id?: string
          message_id: number
          task_id: string
          workspace_id: string
        }
        Update: {
          chat_id?: number
          created_at?: string
          id?: string
          message_id?: number
          task_id?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_task_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bot_task_messages_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      calendar_connections: {
        Row: {
          caldav_calendar_href: string | null
          caldav_calendar_name: string | null
          caldav_discovery_at: string | null
          caldav_password_b64: string | null
          color_index: number
          connected_at: string
          id: string
          is_active: boolean
          last_sync_at: string | null
          oauth_tokens_b64: string
          profile_id: string | null
          provider: string
          provider_account_email: string
          token_expires_at: string | null
        }
        ComputedFields: never
        Insert: {
          caldav_calendar_href?: string | null
          caldav_calendar_name?: string | null
          caldav_discovery_at?: string | null
          caldav_password_b64?: string | null
          color_index?: number
          connected_at?: string
          id?: string
          is_active?: boolean
          last_sync_at?: string | null
          oauth_tokens_b64: string
          profile_id?: string | null
          provider: string
          provider_account_email: string
          token_expires_at?: string | null
        }
        Update: {
          caldav_calendar_href?: string | null
          caldav_calendar_name?: string | null
          caldav_discovery_at?: string | null
          caldav_password_b64?: string | null
          color_index?: number
          connected_at?: string
          id?: string
          is_active?: boolean
          last_sync_at?: string | null
          oauth_tokens_b64?: string
          profile_id?: string | null
          provider?: string
          provider_account_email?: string
          token_expires_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "calendar_connections_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      calendar_event_invitations: {
        Row: {
          copy_event_id: string | null
          created_at: string
          id: string
          invitee_profile_id: string
          inviter_profile_id: string
          responded_at: string | null
          source_event_id: string
          status: string
          telegram_chat_id: number | null
          telegram_message_id: number | null
        }
        ComputedFields: never
        Insert: {
          copy_event_id?: string | null
          created_at?: string
          id?: string
          invitee_profile_id: string
          inviter_profile_id: string
          responded_at?: string | null
          source_event_id: string
          status?: string
          telegram_chat_id?: number | null
          telegram_message_id?: number | null
        }
        Update: {
          copy_event_id?: string | null
          created_at?: string
          id?: string
          invitee_profile_id?: string
          inviter_profile_id?: string
          responded_at?: string | null
          source_event_id?: string
          status?: string
          telegram_chat_id?: number | null
          telegram_message_id?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "calendar_event_invitations_copy_event_id_fkey"
            columns: ["copy_event_id"]
            isOneToOne: false
            referencedRelation: "calendar_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_event_invitations_invitee_profile_id_fkey"
            columns: ["invitee_profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_event_invitations_inviter_profile_id_fkey"
            columns: ["inviter_profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_event_invitations_source_event_id_fkey"
            columns: ["source_event_id"]
            isOneToOne: false
            referencedRelation: "calendar_events"
            referencedColumns: ["id"]
          },
        ]
      }
      calendar_events: {
        Row: {
          connection_id: string | null
          created_at: string
          created_by: string | null
          description: string | null
          end_at: string
          id: string
          is_all_day: boolean
          participants: Json | null
          profile_id: string | null
          provider: string
          recurrence_master_id: string | null
          recurrence_rule: string | null
          recurrence_until: string | null
          reminder_minutes_before: number | null
          remote_event_id: string
          source_event_id: string | null
          source_synced_at: string | null
          start_at: string
          telemost_link: string | null
          title: string
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          connection_id?: string | null
          created_at?: string
          created_by?: string | null
          description?: string | null
          end_at: string
          id?: string
          is_all_day?: boolean
          participants?: Json | null
          profile_id?: string | null
          provider: string
          recurrence_master_id?: string | null
          recurrence_rule?: string | null
          recurrence_until?: string | null
          reminder_minutes_before?: number | null
          remote_event_id: string
          source_event_id?: string | null
          source_synced_at?: string | null
          start_at: string
          telemost_link?: string | null
          title: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          connection_id?: string | null
          created_at?: string
          created_by?: string | null
          description?: string | null
          end_at?: string
          id?: string
          is_all_day?: boolean
          participants?: Json | null
          profile_id?: string | null
          provider?: string
          recurrence_master_id?: string | null
          recurrence_rule?: string | null
          recurrence_until?: string | null
          reminder_minutes_before?: number | null
          remote_event_id?: string
          source_event_id?: string | null
          source_synced_at?: string | null
          start_at?: string
          telemost_link?: string | null
          title?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "calendar_events_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "calendar_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_events_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_events_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_events_recurrence_master_fk"
            columns: ["recurrence_master_id"]
            isOneToOne: false
            referencedRelation: "calendar_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_events_source_event_id_fkey"
            columns: ["source_event_id"]
            isOneToOne: false
            referencedRelation: "calendar_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "calendar_events_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      consolidation_errors: {
        Row: {
          created_at: string
          error_message: string
          id: string
          task_event_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          error_message: string
          id?: string
          task_event_id?: string | null
        }
        Update: {
          created_at?: string
          error_message?: string
          id?: string
          task_event_id?: string | null
        }
        Relationships: []
      }
      dispatch_outbox: {
        Row: {
          agent_name: string
          attempt: number
          created_at: string
          error: string | null
          id: string
          payload: NonNullable<Json>
          published_at: string | null
          status: string
          task_id: string
          wake_sent_at: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          attempt?: number
          created_at?: string
          error?: string | null
          id?: string
          payload?: NonNullable<Json>
          published_at?: string | null
          status?: string
          task_id: string
          wake_sent_at?: string | null
          workspace_id: string
        }
        Update: {
          agent_name?: string
          attempt?: number
          created_at?: string
          error?: string | null
          id?: string
          payload?: NonNullable<Json>
          published_at?: string | null
          status?: string
          task_id?: string
          wake_sent_at?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      dispatch_receipts: {
        Row: {
          acked_at: string | null
          created_at: string
          execution_id: string
          outbox_id: string | null
          receipt: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          acked_at?: string | null
          created_at?: string
          execution_id: string
          outbox_id?: string | null
          receipt: string
          workspace_id: string
        }
        Update: {
          acked_at?: string | null
          created_at?: string
          execution_id?: string
          outbox_id?: string | null
          receipt?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "dispatch_receipts_execution_id_fkey"
            columns: ["execution_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["execution_id"]
          },
          {
            foreignKeyName: "dispatch_receipts_execution_id_fkey"
            columns: ["execution_id"]
            isOneToOne: false
            referencedRelation: "task_executions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_receipts_outbox_id_fkey"
            columns: ["outbox_id"]
            isOneToOne: false
            referencedRelation: "dispatch_outbox"
            referencedColumns: ["id"]
          },
        ]
      }
      enrichment_queue: {
        Row: {
          created_at: string
          id: string
          locked_at: string | null
          payload: NonNullable<Json>
          processed_at: string | null
          scheduled_at: string
          status: string
          type: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          locked_at?: string | null
          payload?: NonNullable<Json>
          processed_at?: string | null
          scheduled_at?: string
          status?: string
          type: string
          workspace_id: string
        }
        Update: {
          created_at?: string
          id?: string
          locked_at?: string | null
          payload?: NonNullable<Json>
          processed_at?: string | null
          scheduled_at?: string
          status?: string
          type?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "enrichment_queue_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      invite_links: {
        Row: {
          code: string
          created_at: string
          created_by: string
          expires_at: string
          id: string
          is_active: boolean
          max_uses: number
          used_count: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          created_by: string
          expires_at: string
          id?: string
          is_active?: boolean
          max_uses?: number
          used_count?: number
          workspace_id: string
        }
        Update: {
          code?: string
          created_at?: string
          created_by?: string
          expires_at?: string
          id?: string
          is_active?: boolean
          max_uses?: number
          used_count?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "invite_links_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invite_links_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invite_links_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      mcp_agent_keys: {
        Row: {
          agent_name: string
          allowed_tools: NonNullable<Json>
          can_send_messages: boolean
          created_at: string
          created_by: string | null
          expires_at: string | null
          id: string
          key_hash: string
          last_used_at: string | null
          max_tasks_per_minute: number
          revoked_at: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          allowed_tools?: NonNullable<Json>
          can_send_messages?: boolean
          created_at?: string
          created_by?: string | null
          expires_at?: string | null
          id?: string
          key_hash: string
          last_used_at?: string | null
          max_tasks_per_minute?: number
          revoked_at?: string | null
          workspace_id: string
        }
        Update: {
          agent_name?: string
          allowed_tools?: NonNullable<Json>
          can_send_messages?: boolean
          created_at?: string
          created_by?: string | null
          expires_at?: string | null
          id?: string
          key_hash?: string
          last_used_at?: string | null
          max_tasks_per_minute?: number
          revoked_at?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "mcp_agent_keys_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "mcp_agent_keys_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "mcp_agent_keys_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      mcp_idempotency_keys: {
        Row: {
          agent_name: string
          created_at: string
          expires_at: string
          id: string
          idempotency_key: string
          request_hash: string
          response: Json | null
          status: string
          tool: string
          updated_at: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          created_at?: string
          expires_at?: string
          id?: string
          idempotency_key: string
          request_hash: string
          response?: Json | null
          status?: string
          tool: string
          updated_at?: string
          workspace_id: string
        }
        Update: {
          agent_name?: string
          created_at?: string
          expires_at?: string
          id?: string
          idempotency_key?: string
          request_hash?: string
          response?: Json | null
          status?: string
          tool?: string
          updated_at?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "mcp_idempotency_keys_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      ops_pg_net_health: {
        Row: {
          checked_at: string
          content_bytes: number
          failed_responses: number
          headers_bytes: number
          heap_bytes: number
          id: number
          queued_requests: number
          response_rows: number
          total_bytes: number
        }
        ComputedFields: never
        Insert: {
          checked_at?: string
          content_bytes: number
          failed_responses: number
          headers_bytes: number
          heap_bytes: number
          id?: never
          queued_requests: number
          response_rows: number
          total_bytes: number
        }
        Update: {
          checked_at?: string
          content_bytes?: number
          failed_responses?: number
          headers_bytes?: number
          heap_bytes?: number
          id?: never
          queued_requests?: number
          response_rows?: number
          total_bytes?: number
        }
        Relationships: []
      }
      profiles: {
        Row: {
          avatar_url: string | null
          created_at: string
          display_name: string
          id: string
          last_active_workspace_id: string | null
          status: string | null
          status_updated_at: string | null
          telegram_id: number
        }
        ComputedFields: never
        Insert: {
          avatar_url?: string | null
          created_at?: string
          display_name?: string
          id: string
          last_active_workspace_id?: string | null
          status?: string | null
          status_updated_at?: string | null
          telegram_id: number
        }
        Update: {
          avatar_url?: string | null
          created_at?: string
          display_name?: string
          id?: string
          last_active_workspace_id?: string | null
          status?: string | null
          status_updated_at?: string | null
          telegram_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "profiles_last_active_workspace_id_fkey"
            columns: ["last_active_workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      sprints: {
        Row: {
          capacity: number | null
          created_at: string
          end_date: string
          goal: string | null
          id: string
          name: string | null
          start_date: string
          status: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          capacity?: number | null
          created_at?: string
          end_date: string
          goal?: string | null
          id?: string
          name?: string | null
          start_date: string
          status?: string
          workspace_id: string
        }
        Update: {
          capacity?: number | null
          created_at?: string
          end_date?: string
          goal?: string | null
          id?: string
          name?: string | null
          start_date?: string
          status?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "sprints_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_attachments: {
        Row: {
          author_type: string
          created_at: string
          execution_id: string | null
          filename: string
          id: string
          mime_type: string
          size_bytes: number
          source: string
          storage_path: string
          submission_id: string | null
          task_id: string
          uploaded_by: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          author_type: string
          created_at?: string
          execution_id?: string | null
          filename: string
          id?: string
          mime_type: string
          size_bytes: number
          source?: string
          storage_path: string
          submission_id?: string | null
          task_id: string
          uploaded_by?: string | null
          workspace_id: string
        }
        Update: {
          author_type?: string
          created_at?: string
          execution_id?: string | null
          filename?: string
          id?: string
          mime_type?: string
          size_bytes?: number
          source?: string
          storage_path?: string
          submission_id?: string | null
          task_id?: string
          uploaded_by?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_attachments_execution_id_fkey"
            columns: ["execution_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["execution_id"]
          },
          {
            foreignKeyName: "task_attachments_execution_id_fkey"
            columns: ["execution_id"]
            isOneToOne: false
            referencedRelation: "task_executions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_submission_id_fkey"
            columns: ["submission_id"]
            isOneToOne: false
            referencedRelation: "task_submissions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_uploaded_by_fkey"
            columns: ["uploaded_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_uploaded_by_fkey"
            columns: ["uploaded_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_attachments_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_column_history: {
        Row: {
          from_column: string | null
          id: string
          moved_at: string
          moved_by: string | null
          task_id: string
          task_version: number | null
          to_column: string
        }
        ComputedFields: never
        Insert: {
          from_column?: string | null
          id?: string
          moved_at?: string
          moved_by?: string | null
          task_id: string
          task_version?: number | null
          to_column: string
        }
        Update: {
          from_column?: string | null
          id?: string
          moved_at?: string
          moved_by?: string | null
          task_id?: string
          task_version?: number | null
          to_column?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_column_history_moved_by_fkey"
            columns: ["moved_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_column_history_moved_by_fkey"
            columns: ["moved_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_column_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      task_comments: {
        Row: {
          author_id: string | null
          author_name: string
          author_type: string
          body: string
          consolidated: boolean
          created_at: string
          deleted_at: string | null
          edited_at: string | null
          id: string
          mentions: string[]
          parent_id: string | null
          ref_task_id: string | null
          source: string
          task_id: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          author_id?: string | null
          author_name: string
          author_type: string
          body: string
          consolidated?: boolean
          created_at?: string
          deleted_at?: string | null
          edited_at?: string | null
          id?: string
          mentions?: string[]
          parent_id?: string | null
          ref_task_id?: string | null
          source?: string
          task_id: string
          workspace_id: string
        }
        Update: {
          author_id?: string | null
          author_name?: string
          author_type?: string
          body?: string
          consolidated?: boolean
          created_at?: string
          deleted_at?: string | null
          edited_at?: string | null
          id?: string
          mentions?: string[]
          parent_id?: string | null
          ref_task_id?: string | null
          source?: string
          task_id?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_comments_author_id_fkey"
            columns: ["author_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_author_id_fkey"
            columns: ["author_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_parent_id_fkey"
            columns: ["parent_id"]
            isOneToOne: false
            referencedRelation: "task_comments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_ref_task_id_fkey"
            columns: ["ref_task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_comments_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_deadline_notifications: {
        Row: {
          created_at: string
          id: string
          kind: string
          notified_on: string
          task_id: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          kind: string
          notified_on?: string
          task_id: string
          workspace_id: string
        }
        Update: {
          created_at?: string
          id?: string
          kind?: string
          notified_on?: string
          task_id?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_deadline_notifications_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_enrichments: {
        Row: {
          ai_hint: string | null
          anomaly: Json | null
          attempts: number
          cognitive_weight: number | null
          enriched_at: string | null
          enrichment_notes: string | null
          enrichment_status: string
          evidence_hash: string | null
          failed_at: string | null
          hint_evidence_card: string | null
          hint_null_reason: string | null
          hint_options_count: number | null
          hint_sources: NonNullable<Json>
          hint_truncated: boolean
          id: string
          last_attempt_at: string | null
          model_used: string | null
          option_fallback: boolean
          prompt_version: string | null
          sp_estimation_type: string | null
          story_points: number | null
          suggested_tags: string[] | null
          task_id: string
          task_version: number | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          ai_hint?: string | null
          anomaly?: Json | null
          attempts?: number
          cognitive_weight?: number | null
          enriched_at?: string | null
          enrichment_notes?: string | null
          enrichment_status?: string
          evidence_hash?: string | null
          failed_at?: string | null
          hint_evidence_card?: string | null
          hint_null_reason?: string | null
          hint_options_count?: number | null
          hint_sources?: NonNullable<Json>
          hint_truncated?: boolean
          id?: string
          last_attempt_at?: string | null
          model_used?: string | null
          option_fallback?: boolean
          prompt_version?: string | null
          sp_estimation_type?: string | null
          story_points?: number | null
          suggested_tags?: string[] | null
          task_id: string
          task_version?: number | null
          workspace_id: string
        }
        Update: {
          ai_hint?: string | null
          anomaly?: Json | null
          attempts?: number
          cognitive_weight?: number | null
          enriched_at?: string | null
          enrichment_notes?: string | null
          enrichment_status?: string
          evidence_hash?: string | null
          failed_at?: string | null
          hint_evidence_card?: string | null
          hint_null_reason?: string | null
          hint_options_count?: number | null
          hint_sources?: NonNullable<Json>
          hint_truncated?: boolean
          id?: string
          last_attempt_at?: string | null
          model_used?: string | null
          option_fallback?: boolean
          prompt_version?: string | null
          sp_estimation_type?: string | null
          story_points?: number | null
          suggested_tags?: string[] | null
          task_id?: string
          task_version?: number | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_enrichments_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: true
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_enrichments_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_events: {
        Row: {
          consolidated: boolean
          created_at: string
          event_type: string
          id: string
          payload: NonNullable<Json>
          task_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          consolidated?: boolean
          created_at?: string
          event_type: string
          id?: string
          payload?: NonNullable<Json>
          task_id?: string | null
          workspace_id: string
        }
        Update: {
          consolidated?: boolean
          created_at?: string
          event_type?: string
          id?: string
          payload?: NonNullable<Json>
          task_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_events_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_executions: {
        Row: {
          agent_name: string
          attempt: number
          claimed_at: string
          closed_at: string | null
          created_at: string
          expires_at: string
          heartbeat_at: string | null
          id: string
          metadata: NonNullable<Json>
          runtime_id: string
          status: string
          summary: string | null
          task_id: string
          terminal_outcome: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_name: string
          attempt?: number
          claimed_at?: string
          closed_at?: string | null
          created_at?: string
          expires_at: string
          heartbeat_at?: string | null
          id?: string
          metadata?: NonNullable<Json>
          runtime_id: string
          status?: string
          summary?: string | null
          task_id: string
          terminal_outcome?: string | null
          workspace_id: string
        }
        Update: {
          agent_name?: string
          attempt?: number
          claimed_at?: string
          closed_at?: string | null
          created_at?: string
          expires_at?: string
          heartbeat_at?: string | null
          id?: string
          metadata?: NonNullable<Json>
          runtime_id?: string
          status?: string
          summary?: string | null
          task_id?: string
          terminal_outcome?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_executions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_executions_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_relations: {
        Row: {
          created_at: string
          created_by: string | null
          from_task_id: string
          id: string
          relation_type: string
          to_task_id: string
          weight: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          from_task_id: string
          id?: string
          relation_type: string
          to_task_id: string
          weight: number
          workspace_id: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          from_task_id?: string
          id?: string
          relation_type?: string
          to_task_id?: string
          weight?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_relations_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_from_task_id_fkey"
            columns: ["from_task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_relations_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      task_submissions: {
        Row: {
          accepted_at: string | null
          accepted_by: string | null
          body_text: string
          created_at: string
          id: string
          links: NonNullable<Json>
          status: string
          submitted_by: string
          target_column: string
          task_id: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          accepted_by?: string | null
          body_text?: string
          created_at?: string
          id?: string
          links?: NonNullable<Json>
          status?: string
          submitted_by: string
          target_column: string
          task_id: string
          workspace_id: string
        }
        Update: {
          accepted_at?: string | null
          accepted_by?: string | null
          body_text?: string
          created_at?: string
          id?: string
          links?: NonNullable<Json>
          status?: string
          submitted_by?: string
          target_column?: string
          task_id?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_submissions_accepted_by_fkey"
            columns: ["accepted_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_accepted_by_fkey"
            columns: ["accepted_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_submitted_by_fkey"
            columns: ["submitted_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_submitted_by_fkey"
            columns: ["submitted_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_submissions_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      tasks: {
        Row: {
          active_claim_id: string | null
          assigned_to: string | null
          clarity_score: number | null
          cognitive_weight: number
          column: string
          complexity: number | null
          created_at: string
          created_by: string | null
          deadline: string | null
          deadline_urgency: string | null
          dedup_key: string | null
          description: string | null
          embedding: string | null
          embedding_hash: string | null
          embedding_updated_at: string | null
          enrichment_strategy: string | null
          escalation_reason: string | null
          handoff_notes: string | null
          handoff_to: string | null
          id: string
          is_blocked: boolean
          is_inbox: boolean
          metadata: NonNullable<Json>
          moved_to_column_at: string | null
          needs_human: boolean
          parent_task_id: string | null
          position: number
          priority: string
          raw_input: string | null
          reviewer_id: string | null
          source: string | null
          sprint_id: string | null
          subtask_index: number | null
          tags: string[]
          task_number: number | null
          title: string
          updated_at: string
          version: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          active_claim_id?: string | null
          assigned_to?: string | null
          clarity_score?: number | null
          cognitive_weight?: number
          column?: string
          complexity?: number | null
          created_at?: string
          created_by?: string | null
          deadline?: string | null
          deadline_urgency?: string | null
          dedup_key?: string | null
          description?: string | null
          embedding?: string | null
          embedding_hash?: string | null
          embedding_updated_at?: string | null
          enrichment_strategy?: string | null
          escalation_reason?: string | null
          handoff_notes?: string | null
          handoff_to?: string | null
          id?: string
          is_blocked?: boolean
          is_inbox?: boolean
          metadata?: NonNullable<Json>
          moved_to_column_at?: string | null
          needs_human?: boolean
          parent_task_id?: string | null
          position?: number
          priority?: string
          raw_input?: string | null
          reviewer_id?: string | null
          source?: string | null
          sprint_id?: string | null
          subtask_index?: number | null
          tags?: string[]
          task_number?: number | null
          title: string
          updated_at?: string
          version?: number
          workspace_id: string
        }
        Update: {
          active_claim_id?: string | null
          assigned_to?: string | null
          clarity_score?: number | null
          cognitive_weight?: number
          column?: string
          complexity?: number | null
          created_at?: string
          created_by?: string | null
          deadline?: string | null
          deadline_urgency?: string | null
          dedup_key?: string | null
          description?: string | null
          embedding?: string | null
          embedding_hash?: string | null
          embedding_updated_at?: string | null
          enrichment_strategy?: string | null
          escalation_reason?: string | null
          handoff_notes?: string | null
          handoff_to?: string | null
          id?: string
          is_blocked?: boolean
          is_inbox?: boolean
          metadata?: NonNullable<Json>
          moved_to_column_at?: string | null
          needs_human?: boolean
          parent_task_id?: string | null
          position?: number
          priority?: string
          raw_input?: string | null
          reviewer_id?: string | null
          source?: string | null
          sprint_id?: string | null
          subtask_index?: number | null
          tags?: string[]
          task_number?: number | null
          title?: string
          updated_at?: string
          version?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "tasks_active_claim_id_fkey"
            columns: ["active_claim_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["execution_id"]
          },
          {
            foreignKeyName: "tasks_active_claim_id_fkey"
            columns: ["active_claim_id"]
            isOneToOne: false
            referencedRelation: "task_executions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_handoff_to_fkey"
            columns: ["handoff_to"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_handoff_to_fkey"
            columns: ["handoff_to"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_parent_task_id_fkey"
            columns: ["parent_task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_reviewer_id_fkey"
            columns: ["reviewer_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_reviewer_id_fkey"
            columns: ["reviewer_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_sprint_id_fkey"
            columns: ["sprint_id"]
            isOneToOne: false
            referencedRelation: "sprints"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      telegram_message_queue: {
        Row: {
          attachments: NonNullable<Json>
          created_at: string
          error_message: string | null
          failed_at: string | null
          id: string
          max_retries: number
          message: string
          metadata: NonNullable<Json>
          priority: string
          retry_count: number
          sent_at: string | null
          source_agent: string
          status: string
          telegram_chat_id: string
          updated_at: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          attachments?: NonNullable<Json>
          created_at?: string
          error_message?: string | null
          failed_at?: string | null
          id?: string
          max_retries?: number
          message: string
          metadata?: NonNullable<Json>
          priority?: string
          retry_count?: number
          sent_at?: string | null
          source_agent: string
          status?: string
          telegram_chat_id: string
          updated_at?: string
          workspace_id: string
        }
        Update: {
          attachments?: NonNullable<Json>
          created_at?: string
          error_message?: string | null
          failed_at?: string | null
          id?: string
          max_retries?: number
          message?: string
          metadata?: NonNullable<Json>
          priority?: string
          retry_count?: number
          sent_at?: string | null
          source_agent?: string
          status?: string
          telegram_chat_id?: string
          updated_at?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "telegram_message_queue_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workers: {
        Row: {
          created_at: string
          display_name: string
          id: string
          is_active: boolean
          role: string | null
          role_title: string | null
          source_id: string
          type: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          display_name: string
          id?: string
          is_active?: boolean
          role?: string | null
          role_title?: string | null
          source_id: string
          type: string
          workspace_id: string
        }
        Update: {
          created_at?: string
          display_name?: string
          id?: string
          is_active?: boolean
          role?: string | null
          role_title?: string | null
          source_id?: string
          type?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workers_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_assistant_settings: {
        Row: {
          access_mode: string
          audience: string
          connector_id: string
          created_at: string
          created_by: string | null
          files_enabled: boolean
          history_limit: number
          policy: string
          updated_at: string
          web_enabled: boolean
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          access_mode?: string
          audience?: string
          connector_id: string
          created_at?: string
          created_by?: string | null
          files_enabled?: boolean
          history_limit?: number
          policy?: string
          updated_at?: string
          web_enabled?: boolean
          workspace_id: string
        }
        Update: {
          access_mode?: string
          audience?: string
          connector_id?: string
          created_at?: string
          created_by?: string | null
          files_enabled?: boolean
          history_limit?: number
          policy?: string
          updated_at?: string
          web_enabled?: boolean
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_assistant_settings_connector_id_fkey"
            columns: ["connector_id"]
            isOneToOne: false
            referencedRelation: "agent_connectors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_assistant_settings_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_assistant_settings_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_doc_chunks: {
        Row: {
          chunk_index: number
          content: string
          created_at: string
          document_id: string
          embedding: string | null
          id: string
          meta_headers: Json | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          chunk_index: number
          content: string
          created_at?: string
          document_id: string
          embedding?: string | null
          id?: string
          meta_headers?: Json | null
          workspace_id: string
        }
        Update: {
          chunk_index?: number
          content?: string
          created_at?: string
          document_id?: string
          embedding?: string | null
          id?: string
          meta_headers?: Json | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_doc_chunks_document_id_fkey"
            columns: ["document_id"]
            isOneToOne: false
            referencedRelation: "workspace_documents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_chunks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_doc_links: {
        Row: {
          created_at: string
          from_document_id: string
          id: string
          relation_type: string
          target_kind: string
          target_ref: string
          to_document_id: string | null
          to_task_id: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          from_document_id: string
          id?: string
          relation_type?: string
          target_kind: string
          target_ref: string
          to_document_id?: string | null
          to_task_id?: string | null
          workspace_id: string
        }
        Update: {
          created_at?: string
          from_document_id?: string
          id?: string
          relation_type?: string
          target_kind?: string
          target_ref?: string
          to_document_id?: string | null
          to_task_id?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_doc_links_from_document_id_fkey"
            columns: ["from_document_id"]
            isOneToOne: false
            referencedRelation: "workspace_documents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_document_id_fkey"
            columns: ["to_document_id"]
            isOneToOne: false
            referencedRelation: "workspace_documents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_to_task_id_fkey"
            columns: ["to_task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_doc_links_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_document_findings: {
        Row: {
          code: string
          created_at: string
          document_id: string
          id: string
          line_no: number | null
          message: string
          section: string | null
          severity: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          document_id: string
          id?: string
          line_no?: number | null
          message: string
          section?: string | null
          severity: string
          workspace_id: string
        }
        Update: {
          code?: string
          created_at?: string
          document_id?: string
          id?: string
          line_no?: number | null
          message?: string
          section?: string | null
          severity?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_document_findings_document_id_fkey"
            columns: ["document_id"]
            isOneToOne: false
            referencedRelation: "workspace_documents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_document_findings_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_documents: {
        Row: {
          checksum: string
          chunk_count: number
          created_at: string
          description: string | null
          doc_status: string | null
          doc_type: string | null
          error_code: string | null
          file_type: string | null
          filename: string
          frontmatter: NonNullable<Json>
          id: string
          lint_summary: NonNullable<Json>
          size_bytes: number
          stale_after: string | null
          status: string
          storage_path: string | null
          tags: string[]
          title: string | null
          trust: string | null
          uploaded_by: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          checksum: string
          chunk_count?: number
          created_at?: string
          description?: string | null
          doc_status?: string | null
          doc_type?: string | null
          error_code?: string | null
          file_type?: string | null
          filename: string
          frontmatter?: NonNullable<Json>
          id?: string
          lint_summary?: NonNullable<Json>
          size_bytes: number
          stale_after?: string | null
          status?: string
          storage_path?: string | null
          tags?: string[]
          title?: string | null
          trust?: string | null
          uploaded_by?: string | null
          workspace_id: string
        }
        Update: {
          checksum?: string
          chunk_count?: number
          created_at?: string
          description?: string | null
          doc_status?: string | null
          doc_type?: string | null
          error_code?: string | null
          file_type?: string | null
          filename?: string
          frontmatter?: NonNullable<Json>
          id?: string
          lint_summary?: NonNullable<Json>
          size_bytes?: number
          stale_after?: string | null
          status?: string
          storage_path?: string | null
          tags?: string[]
          title?: string | null
          trust?: string | null
          uploaded_by?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_documents_uploaded_by_fkey"
            columns: ["uploaded_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_documents_uploaded_by_fkey"
            columns: ["uploaded_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_documents_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_links: {
        Row: {
          created_at: string
          created_by: string | null
          id: string
          name: string
          url: string
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          id?: string
          name: string
          url: string
          workspace_id: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          id?: string
          name?: string
          url?: string
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_links_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_links_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_links_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_settings: {
        Row: {
          agent_quotas: NonNullable<Json>
          ai_mutations_per_day: number | null
          board_ops_per_day: number | null
          data_sharing_level: string
          deadline_signals: Json | null
          doc_kb_config: NonNullable<Json>
          enable_cognitive_budget: boolean
          f04_config: NonNullable<Json>
          flow_config: NonNullable<Json>
          quota_config: NonNullable<Json>
          realtime_subscription_level: string
          standup_config: NonNullable<Json>
          story_points_config: NonNullable<Json>
          updated_at: string
          velocity_window_days: number
          workspace_context: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          agent_quotas?: NonNullable<Json>
          ai_mutations_per_day?: number | null
          board_ops_per_day?: number | null
          data_sharing_level?: string
          deadline_signals?: Json | null
          doc_kb_config?: NonNullable<Json>
          enable_cognitive_budget?: boolean
          f04_config?: NonNullable<Json>
          flow_config?: NonNullable<Json>
          quota_config?: NonNullable<Json>
          realtime_subscription_level?: string
          standup_config?: NonNullable<Json>
          story_points_config?: NonNullable<Json>
          updated_at?: string
          velocity_window_days?: number
          workspace_context?: string | null
          workspace_id: string
        }
        Update: {
          agent_quotas?: NonNullable<Json>
          ai_mutations_per_day?: number | null
          board_ops_per_day?: number | null
          data_sharing_level?: string
          deadline_signals?: Json | null
          doc_kb_config?: NonNullable<Json>
          enable_cognitive_budget?: boolean
          f04_config?: NonNullable<Json>
          flow_config?: NonNullable<Json>
          quota_config?: NonNullable<Json>
          realtime_subscription_level?: string
          standup_config?: NonNullable<Json>
          story_points_config?: NonNullable<Json>
          updated_at?: string
          velocity_window_days?: number
          workspace_context?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_settings_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_task_counters: {
        Row: {
          last_number: number
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          last_number?: number
          workspace_id: string
        }
        Update: {
          last_number?: number
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_task_counters_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_telegram_chats: {
        Row: {
          assistant_enabled: boolean
          chat_id: number
          id: string
          is_active: boolean
          linked_at: string
          linked_by: string | null
          notification_settings: NonNullable<Json>
          title: string | null
          workspace_id: string
        }
        ComputedFields: never
        Insert: {
          assistant_enabled?: boolean
          chat_id: number
          id?: string
          is_active?: boolean
          linked_at?: string
          linked_by?: string | null
          notification_settings?: NonNullable<Json>
          title?: string | null
          workspace_id: string
        }
        Update: {
          assistant_enabled?: boolean
          chat_id?: number
          id?: string
          is_active?: boolean
          linked_at?: string
          linked_by?: string | null
          notification_settings?: NonNullable<Json>
          title?: string | null
          workspace_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workspace_telegram_chats_linked_by_fkey"
            columns: ["linked_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workspace_telegram_chats_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspaces: {
        Row: {
          created_at: string
          id: string
          name: string
          owner_id: string
          plan: string
          slug: string
          task_prefix: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          name: string
          owner_id?: string
          plan?: string
          slug: string
          task_prefix?: string | null
        }
        Update: {
          created_at?: string
          id?: string
          name?: string
          owner_id?: string
          plan?: string
          slug?: string
          task_prefix?: string | null
        }
        Relationships: []
      }
    }
    Views: {
      bottleneck_columns: {
        Row: {
          column_name: string | null
          multiplier: number | null
          severity: string | null
          task_count: number | null
          wip_limit: number | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: []
      }
      duplicate_tasks: {
        Row: {
          similarity: number | null
          task1_id: string | null
          task2_id: string | null
          title1: string | null
          title2: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      handoff_chain: {
        Row: {
          column: string | null
          first_handoff_at: string | null
          handoff_count: number | null
          hours_in_chain: number | null
          last_handoff_at: string | null
          task_id: string | null
          title: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_events_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      orphan_blockers: {
        Row: {
          assigned_to: string | null
          assignee_name: string | null
          column: string | null
          hours_blocked: number | null
          id: string | null
          moved_to_column_at: string | null
          title: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      overloaded_workers: {
        Row: {
          display_name: string | null
          id: string | null
          threshold: number | null
          total_load: number | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "workers_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      pending_escalations: {
        Row: {
          assigned_agent: string | null
          escalation_reason: string | null
          hours_pending: number | null
          id: string | null
          moved_to_column_at: string | null
          title: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      review_backlog: {
        Row: {
          review_count: number | null
          reviewer_id: string | null
          reviewer_name: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_reviewer_id_fkey"
            columns: ["reviewer_id"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_reviewer_id_fkey"
            columns: ["reviewer_id"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      stale_blocked: {
        Row: {
          assigned_to: string | null
          column: string | null
          id: string | null
          moved_to_column_at: string | null
          title: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Insert: {
          assigned_to?: string | null
          column?: string | null
          id?: string | null
          moved_to_column_at?: string | null
          title?: string | null
          workspace_id?: string | null
        }
        Update: {
          assigned_to?: string | null
          column?: string | null
          id?: string | null
          moved_to_column_at?: string | null
          title?: string | null
          workspace_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      stopped_tasks: {
        Row: {
          agent_name: string | null
          execution_id: string | null
          moved_to_column_at: string | null
          resume_agent_name: string | null
          resume_available: boolean | null
          stop_reason: string | null
          stopped_at: string | null
          stopped_by_name: string | null
          task_id: string | null
          task_number: number | null
          title: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      stuck_tasks: {
        Row: {
          assigned_to: string | null
          assignee_name: string | null
          column: string | null
          hours_stuck: number | null
          id: string | null
          moved_to_column_at: string | null
          title: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      velocity_drop: {
        Row: {
          current_velocity: number | null
          previous_velocity: number | null
          ratio: number | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "tasks_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      waiting_agent_tasks: {
        Row: {
          agent_name: string | null
          assigned_to: string | null
          connector_paused: boolean | null
          task_id: string | null
          title: string | null
          waiting_since: string | null
          workspace_id: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task1_id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "duplicate_tasks"
            referencedColumns: ["task2_id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "orphan_blockers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "pending_escalations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stale_blocked"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stopped_tasks"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stuck_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dispatch_outbox_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "overloaded_workers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "workers"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      _dfs_check_cycle: {
        Args: {
          p_current_id: string
          p_target_id: string
          p_visited: string[]
          p_workspace_id: string
        }
        Returns: boolean
      }
      accept_invite_link:
        | {
            Args: { p_code: string }
            Returns: {
              invite_id: string
              workspace_id: string
            }[]
          }
        | {
            Args: {
              p_code: string
              p_display_name: string
              p_source_id: string
            }
            Returns: {
              invite_id: string
              workspace_id: string
            }[]
          }
      agent_connector_active: {
        Args: { p_agent_name: string; p_workspace_id: string }
        Returns: boolean
      }
      agent_connector_delete_secret: {
        Args: { p_connector_id: string }
        Returns: undefined
      }
      agent_connector_get_secret: {
        Args: { p_connector_id: string }
        Returns: string
      }
      agent_connector_set_secret: {
        Args: { p_connector_id: string; p_secret: string }
        Returns: string
      }
      agent_find_tasks: {
        Args: {
          p_column?: string
          p_cursor?: Json
          p_include_subtasks?: boolean
          p_limit?: number
          p_query: string
          p_workspace_id: string
        }
        Returns: Json
      }
      agent_list_tasks_by_column: {
        Args: {
          p_agent_worker_id?: string
          p_column: string
          p_cursor?: Json
          p_include_description?: boolean
          p_limit?: number
          p_sort_by_blocking_value?: boolean
          p_workspace_id: string
        }
        Returns: Json
      }
      agent_runs_due: { Args: { p_limit?: number }; Returns: Json }
      agent_runtime_pending: { Args: { p_limit?: number }; Returns: Json }
      apply_task_embedding: {
        Args: {
          p_embedding: number[]
          p_embedding_hash: string
          p_embedding_updated_at: string
          p_expected_version: number
          p_task_id: string
        }
        Returns: Json
      }
      apply_task_enrichment: {
        Args: {
          p_cognitive_weight: number
          p_expected_version: number
          p_task_id: string
        }
        Returns: Json
      }
      assert_vector_index_health: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      check_and_decrement_quota: {
        Args: {
          p_agent_name: string
          p_cost?: number
          p_kind?: string
          p_workspace_id: string
        }
        Returns: Json
      }
      claim_assistant_question: {
        Args: { p_question_id?: string }
        Returns: {
          access_mode: string
          answer_message_id: number | null
          attempts: number
          audience: string
          chat_id: number
          connector_id: string
          created_at: string
          error: string | null
          files_enabled: boolean
          finished_at: string | null
          id: string
          message_thread_id: number | null
          metadata: NonNullable<Json>
          policy: string
          question: string
          reply_to_message_id: number | null
          role: string
          started_at: string | null
          status: string
          telegram_update_id: number | null
          telegram_user_id: number
          thread_id: string | null
          web_enabled: boolean
          worker_id: string | null
          workspace_id: string
        }[]
        SetofOptions: {
          from: "*"
          to: "assistant_questions"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      complete_sprint: {
        Args: { p_new_sprint?: Json; p_resolutions?: Json; p_sprint_id: string }
        Returns: Json
      }
      consume_bot_task_draft: {
        Args: { p_draft_id: string }
        Returns: {
          chat_id: number
          description: string
          source: string
          title: string
          user_id: string
        }[]
      }
      consume_latest_bot_task_draft: {
        Args: { p_chat_id: number }
        Returns: {
          chat_id: number
          description: string
          source: string
          title: string
          user_id: string
        }[]
      }
      create_board_history_document: {
        Args: {
          p_checksum: string
          p_filename: string
          p_size_bytes: number
          p_storage_path: string
          p_uploaded_by: string
          p_workspace_id: string
        }
        Returns: string
      }
      create_bot_task_draft: {
        Args: {
          p_chat_id: number
          p_description?: string
          p_source?: string
          p_title: string
          p_user_id: string
        }
        Returns: string
      }
      create_invite_link: {
        Args: { p_code: string; p_created_by: string; p_workspace_id: string }
        Returns: {
          code: string
          invite_id: string
        }[]
      }
      create_task_block_relation: {
        Args: {
          p_created_by: string
          p_from_task_id: string
          p_to_task_id: string
          p_workspace_id: string
        }
        Returns: string
      }
      deadline_notify_tick: { Args: { p_batch?: number }; Returns: number }
      delete_task_block_relation: {
        Args: {
          p_relation_id: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      detect_circular_dependency: {
        Args: {
          p_from_task_id: string
          p_to_task_id: string
          p_workspace_id: string
        }
        Returns: boolean
      }
      document_duplicate_report: {
        Args: Record<PropertyKey, never>
        Returns: {
          checksum: string
          duplicates: number
          filenames: string[]
          workspace_id: string
        }[]
      }
      ensure_edge_fn_url: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      find_duplicate_tasks: {
        Args: {
          p_task_id: string
          p_threshold?: number
          p_title: string
          p_workspace_id: string
        }
        Returns: {
          id: string
          similarity: number
          title: string
        }[]
      }
      find_task_by_full_id: { Args: { p_full_id: string }; Returns: string }
      gc_agent_tool_usage: {
        Args: {
          p_batch?: number
          p_max_total?: number
          p_retention_days?: number
        }
        Returns: number
      }
      gc_bot_review_fix_pending: { Args: { p_batch?: number }; Returns: number }
      gc_consolidation_errors: { Args: { p_batch?: number }; Returns: number }
      gc_enrichment_queue_failed: {
        Args: { p_batch?: number }
        Returns: number
      }
      gc_extension_tables: { Args: Record<PropertyKey, never>; Returns: Json }
      gc_ops_history: { Args: { p_batch?: number }; Returns: number }
      gc_orphan_task_attachments: {
        Args: { p_batch?: number }
        Returns: number
      }
      gc_task_events: { Args: { p_batch?: number }; Returns: number }
      gc_telegram_message_queue: { Args: { p_batch?: number }; Returns: number }
      get_agent_runtime_secret: {
        Args: Record<PropertyKey, never>
        Returns: string
      }
      get_attention_bundle: {
        Args: { p_telegram_id: number; p_workspace_ids?: string[] }
        Returns: Json
      }
      get_board_counts_bundle: {
        Args: { p_telegram_id: number; p_workspace_ids?: string[] }
        Returns: Json
      }
      get_bot_notify_cron_secret: {
        Args: Record<PropertyKey, never>
        Returns: string
      }
      get_calendar_reminder_cron_secret: {
        Args: Record<PropertyKey, never>
        Returns: string
      }
      get_edge_fn_url: { Args: Record<PropertyKey, never>; Returns: string }
      get_my_workspace_ids: {
        Args: Record<PropertyKey, never>
        Returns: string[]
      }
      get_task_card_data: { Args: { p_task_id: string }; Returns: Json }
      get_task_card_data_by_full_id: {
        Args: { p_full_id: string }
        Returns: Json
      }
      get_task_feed: {
        Args: {
          p_cursor_created?: string
          p_cursor_id?: string
          p_limit?: number
          p_task_id: string
        }
        Returns: {
          author_id: string
          author_name: string
          author_type: string
          body: string
          created_at: string
          edited_at: string
          item_id: string
          kind: string
          payload: Json
        }[]
      }
      get_task_subgraph: {
        Args: { p_task_id: string; p_workspace_id: string }
        Returns: {
          depth: number
          from_task_id: string
          relation_type: string
          to_task_id: string
          weight: number
        }[]
      }
      get_workspace_core: {
        Args: {
          p_metrics_workspace_id?: string
          p_telegram_id: number
          p_workspace_ids?: string[]
        }
        Returns: Json
      }
      get_workspace_metrics: {
        Args: { p_telegram_id: number; p_workspace_id: string }
        Returns: Json
      }
      get_workspace_operational_context: {
        Args: { p_workspace_id: string }
        Returns: Json
      }
      guard_health_snapshot: { Args: Record<PropertyKey, never>; Returns: Json }
      is_workspace_admin: { Args: { p_workspace_id: string }; Returns: boolean }
      is_workspace_owner: { Args: { p_workspace_id: string }; Returns: boolean }
      match_agent_memory: {
        Args: {
          match_count: number
          min_similarity: number
          p_workspace_id: string
          query_embedding: string
        }
        Returns: {
          memory_id: string
          period_start: string
          similarity: number
          summary_text: string
          task_id: string
        }[]
      }
      match_doc_chunks: {
        Args: {
          match_count: number
          min_similarity: number
          p_workspace_id: string
          query_embedding: string
        }
        Returns: {
          chunk_id: string
          content: string
          filename: string
          meta_headers: Json
          similarity: number
        }[]
      }
      match_tasks: {
        Args: {
          exclude_task_id: string
          match_count: number
          min_similarity: number
          p_workspace_id: string
          query_embedding: string
        }
        Returns: {
          similarity: number
          task_id: string
        }[]
      }
      next_task_number: { Args: { p_workspace_id: string }; Returns: number }
      operator_checkpoint_decision: {
        Args: {
          p_action: string
          p_actor_worker_id: string
          p_comment?: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      operator_handoff_to_human: {
        Args: {
          p_actor_worker_id: string
          p_target_worker_id: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      operator_resume_stopped_task: {
        Args: {
          p_actor_worker_id: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      operator_retry_escalation: {
        Args: {
          p_actor_worker_id: string
          p_answer?: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      operator_retry_failed_task: {
        Args: {
          p_actor_worker_id: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      operator_unblock_task: {
        Args: {
          p_actor_worker_id: string
          p_task_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      ops_ack: {
        Args: {
          p_execution_id: string
          p_receipt: string
          p_runtime_id: string
        }
        Returns: Json
      }
      ops_cancel: {
        Args: {
          p_actor_worker_id: string
          p_execution_id: string
          p_reason?: string
        }
        Returns: Json
      }
      ops_ensure_worker: {
        Args: { p_agent_name: string; p_workspace_id: string }
        Returns: string
      }
      ops_error: {
        Args: { p_code: string; p_details?: Json; p_message: string }
        Returns: Json
      }
      ops_heartbeat: {
        Args: { p_execution_id: string; p_runtime_id: string }
        Returns: Json
      }
      ops_lease: {
        Args: {
          p_agent_name: string
          p_limit?: number
          p_runtime_id: string
          p_workspace_id: string
        }
        Returns: Json
      }
      ops_nack: {
        Args: {
          p_detail?: string
          p_execution_id: string
          p_reason: string
          p_receipt: string
          p_runtime_id: string
        }
        Returns: Json
      }
      ops_publisher_tick: { Args: { p_batch?: number }; Returns: undefined }
      ops_reaper_tick: { Args: { p_batch?: number }; Returns: number }
      ops_terminal: {
        Args: {
          p_execution_id: string
          p_metadata?: Json
          p_next_owner?: string
          p_outcome: string
          p_runtime_id: string
          p_summary?: string
          p_task_id: string
          p_task_version: number
        }
        Returns: Json
      }
      process_duplicate_check: {
        Args: { p_batch?: number; p_stale_after?: string }
        Returns: {
          alerted: number
          no_match: number
          processed: number
          skipped_orphans: number
          skipped_stale: number
        }[]
      }
      purge_expired_bot_attach_pending: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      purge_expired_bot_task_drafts: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      record_pg_net_health: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      review_action: {
        Args: {
          p_action: string
          p_actor_worker_id: string
          p_reason?: string
          p_task_id: string
          p_version: number
        }
        Returns: Json
      }
      search_doc_chunks: {
        Args: {
          p_document_id?: string
          p_match_count?: number
          p_min_similarity?: number
          p_query: string
          p_query_embedding?: string
          p_workspace_id: string
        }
        Returns: {
          channels: string[]
          chunk_id: string
          content: string
          doc_title: string
          document_id: string
          filename: string
          score: number
          section: string
          similarity: number
        }[]
      }
      search_tasks_lexical: {
        Args: {
          p_filters?: Json
          p_limit?: number
          p_query: string
          p_workspace_ids: string[]
        }
        Returns: {
          channel: string
          column_name: string
          id: string
          priority: string
          score: number
          task_number: number
          title: string
          workspace_id: string
        }[]
      }
      search_tasks_semantic: {
        Args: {
          p_match_count?: number
          p_min_similarity?: number
          p_workspace_ids: string[]
          query_embedding: string
        }
        Returns: {
          column_name: string
          id: string
          priority: string
          similarity: number
          task_number: number
          title: string
          workspace_id: string
        }[]
      }
      send_alert_immediate: {
        Args: {
          p_alert_type: string
          p_task_id: string
          p_text: string
          p_workspace_id: string
        }
        Returns: undefined
      }
      submit_task: {
        Args: {
          p_attachment_ids?: string[]
          p_body_text: string
          p_edited?: boolean
          p_expected_version?: number
          p_links?: Json
          p_profile_id: string
          p_target_column: string
          p_task_id: string
        }
        Returns: Json
      }
      sweep_assistant_questions: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      sync_task_blocked_state: {
        Args: { p_task_id: string; p_workspace_id: string }
        Returns: boolean
      }
      task_full_id: { Args: { p_task_id: string }; Returns: string }
      transfer_workspace_ownership: {
        Args: { p_to_worker_id: string; p_workspace_id: string }
        Returns: undefined
      }
      upsert_task_comment_notify_job: {
        Args: {
          p_author_name: string
          p_comment_id: string
          p_excerpt: string
          p_is_mention: boolean
          p_scheduled_at: string
          p_task_id: string
          p_worker_id: string
          p_workspace_id: string
        }
        Returns: undefined
      }
      vector_index_health: {
        Args: Record<PropertyKey, never>
        Returns: {
          index_method: string
          index_name: string
          lists_param: number
          row_count: number
          rows_per_list: number
          table_name: string
          verdict: string
        }[]
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
