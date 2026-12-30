// /api/mcp — Streamable HTTP MCP endpoint (MCP Contract v0.8.0 §2.4.2).
// Stateless JSON-RPC 2.0: initialize / tools/list / tools/call / ping.
// Auth: Authorization Bearer <mcp_agent_keys.key> + X-Agent-Name header.
// workspace_id always resolves from the key (A-7); the agent worker is ensured
// app-level on EVERY authenticated tool call (INV-04; migration 052 removed
// the DB trigger — resolveAgentWorkerId is the single onboarding point).

import {
  bearerFromHeaders,
  assertAgentRequest,
  assertAllowedOrigin,
  invalidParams,
  DomainError,
  resolveAgentWorkerId,
} from '../../../../lib/shared/mcpAuth';
import {
  domainErrorFromBody,
  errorPolicyFor,
  toDomainError,
} from '../../../../lib/shared/errors';
import { recordToolUsage } from '../../../../lib/shared/toolUsage';
import {
  TOOL_ANNOTATIONS,
  TOOL_OUTPUT_SCHEMAS,
} from '../../../../lib/shared/mcpToolSchemas';
import {
  IDEMPOTENCY_SUPPORTED_TOOLS,
  runIdempotentTool,
} from '../../../../lib/shared/idempotency';
import { DRY_RUN_SUPPORTED_TOOLS } from '../../../../lib/shared/dryRun';
import { SUPPORTED_LIST_FIELDS } from '../../../../lib/shared/taskFields';
import type { AgentRequestContext } from '../../../../lib/shared/mcpAuth';
import {
  negotiateProtocolVersion,
  negotiateInitializeProtocol,
  formatToolCallResult,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '../../../../lib/shared/mcpProtocol';
import {
  maxRequestBodyBytes,
  declaredBodySize,
  byteLength,
} from '../../../../lib/shared/requestLimits';
import { validateToolArguments } from '../../../../lib/shared/schemaValidation';
import { getTasksByColumn } from '../../../../lib/domain/agent/getTasksByColumn';
import { findTasks } from '../../../../lib/domain/agent/findTasks';
import { getWorkspaceSettings } from '../../../../lib/domain/agent/getWorkspaceSettings';
import { createTask } from '../../../../lib/domain/agent/createTask';
import { createTasks } from '../../../../lib/domain/agent/createTasks';
import { updateTask } from '../../../../lib/domain/agent/updateTask';
import { updateTasks } from '../../../../lib/domain/agent/updateTasks';
import { deleteTask } from '../../../../lib/domain/agent/deleteTask';
import { getSubtasks } from '../../../../lib/domain/agent/getSubtasks';
import { moveTask } from '../../../../lib/domain/agent/moveTask';
import { escalateTask } from '../../../../lib/domain/agent/escalateTask';
import { handoffTask } from '../../../../lib/domain/agent/handoffTask';
import { sendMessageToChat } from '../../../../lib/domain/agent/sendMessageToChat';
import { getTaskContext } from '../../../../lib/domain/agent/getTaskContext';
import { getTaskComments } from '../../../../lib/domain/agent/getTaskComments';
import { searchDocs } from '../../../../lib/domain/agent/searchDocs';
import { getDoc } from '../../../../lib/domain/agent/getDoc';
import { attachTaskFile } from '../../../../lib/domain/agent/attachTaskFile';
import { updateDocSection } from '../../../../lib/domain/agent/updateDocSection';
import { addRelation } from '../../../../lib/domain/agent/addRelation';
import { removeRelation } from '../../../../lib/domain/agent/removeRelation';
import { addComment } from '../../../../lib/domain/agent/addComment';
import { getAgentStatus } from '../../../../lib/domain/agent/getAgentStatus';
import { undo } from '../../../../lib/domain/agent/undo';
import {
  opsLeaseCore,
  opsHeartbeatCore,
  opsTerminalCore,
  opsAckCore,
  opsNackCore,
} from '../../../../lib/shared/opsTools';
import {
  OpsApiError,
  type OpsRequestContext,
} from '../../../../lib/shared/opsTransport';

// ============================================================================
// Tool definitions (contract §4.1–4.9)
// ============================================================================

const TOOL_DEFINITIONS = [
  {
    name: 'get_tasks_by_column',
    description:
      'List tasks in a board column. Use to see what is queued/in progress/in review. ' +
      'The response always carries total (tasks in the column) and truncated; ' +
      'when truncated is true, pass next_cursor as cursor to read the next page.',
    inputSchema: {
      type: 'object',
      properties: {
        column: { type: 'string', enum: ['backlog', 'in_progress', 'review', 'done'] },
        limit: { type: 'number', maximum: 200 },
        assigned_to_me: { type: 'boolean' },
        sort_by_blocking_value: { type: 'boolean' },
        fields: {
          type: 'array',
          items: { type: 'string', enum: [...SUPPORTED_LIST_FIELDS] },
          description:
            'Extra task fields to include in each result (description, priority, deadline, tags, complexity, created_at, updated_at, needs_human). ' +
            'Without them only the base set is returned, and reading them costs one extra call per page.',
        },
        cursor: {
          type: 'string',
          description: 'next_cursor from the previous page (opaque)',
        },
      },
    },
  },
  {
    name: 'find_tasks',
    description:
      'Search tasks of this workspace by full id (e.g. ONIT-42), task number, task UUID, or a title substring. ' +
      'Read-only. Subtasks are hidden unless include_subtasks=true (they have no task number). ' +
      'The response carries total/truncated/next_cursor; page with cursor while truncated is true.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200 },
        include_subtasks: { type: 'boolean' },
        column: {
          type: 'string',
          enum: ['backlog', 'in_progress', 'review', 'done'],
          description: 'Search only in this column; omit to search the whole board.',
        },
        fields: {
          type: 'array',
          items: { type: 'string', enum: [...SUPPORTED_LIST_FIELDS] },
          description:
            'Extra task fields to include in each result (description, priority, deadline, tags, complexity, created_at, updated_at, needs_human). ' +
            'Without them only the base set is returned, and reading them costs one extra call per page.',
        },
        limit: { type: 'number', maximum: 200 },
        cursor: { type: 'string', description: 'next_cursor from the previous page' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_workspace_settings',
    description: 'Read workspace settings: cognitive budget, flow config, context.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_task',
    description: 'Create a task on the board. Returns full_id like ONI-42.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        column: { type: 'string', enum: ['backlog', 'in_progress', 'review'] },
        assignee: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        deadline: { type: 'string', description: 'ISO 8601' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        complexity: { type: 'number', enum: [1, 2, 3] },
        blocked_by: { type: 'string', description: 'UUID of blocker task' },
      },
      required: ['title'],
    },
  },
  {
    name: 'create_tasks',
    description:
      'Create up to 50 tasks in one call. One request counts as one work quota unit; partial success — see results per item. ' +
      'blocked_by may be a task UUID or temp_key of another item in this batch (blockers are created first). ' +
      'The task creation rate limit counts batch requests, not elements. Pass dry_run: true to validate and preview without writing.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              column: { type: 'string', enum: ['backlog', 'in_progress', 'review'] },
              assignee: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              deadline: { type: 'string', description: 'ISO 8601' },
              priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
              complexity: { type: 'number', enum: [1, 2, 3] },
              blocked_by: {
                type: 'string',
                description: 'Blocker task UUID or temp_key of another item in this batch',
              },
              temp_key: {
                type: 'string',
                maxLength: 100,
                description: 'Temporary key for referencing this item from blocked_by inside the batch',
              },
            },
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'update_task',
    description:
      'Edit fields of an existing task: title, description, priority, deadline, tags, complexity, assignee. ' +
      'Does NOT move the task between columns (use move_task / ops_terminal). ' +
      'Requires version (optimistic locking). Allowed only when the agent created the task or is its assignee; ' +
      'escalated tasks (needs_human) are frozen. assignee = workers.source_id (profile uuid or agent name); null clears it. ' +
      'A subtask can only be assigned to an active human worker.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        version: { type: 'number', description: 'Current task version (CAS).' },
        title: { type: 'string', maxLength: 500 },
        description: { type: 'string' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        deadline: { type: ['string', 'null'], description: 'ISO 8601; null clears the deadline.' },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        complexity: { type: 'number', enum: [1, 2, 3] },
        assignee: {
          type: ['string', 'null'],
          description: 'workers.source_id; null clears the assignee.',
        },
      },
      required: ['task_id', 'version'],
    },
  },
  {
    name: 'update_tasks',
    description:
      'Edit fields of up to 50 tasks in one call. One request counts as one board quota unit; partial success — see results per item. ' +
      'Each item needs task_id and version (optimistic locking) and follows the same permission rules as update_task. ' +
      'Pass dry_run: true to validate and preview without writing.',
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              task_id: { type: 'string' },
              version: { type: 'number', description: 'Current task version (CAS).' },
              title: { type: 'string', maxLength: 500 },
              description: { type: 'string' },
              priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
              deadline: { type: ['string', 'null'], description: 'ISO 8601; null clears the deadline.' },
              tags: { type: 'array', items: { type: 'string' }, maxItems: 50 },
              complexity: { type: 'number', enum: [1, 2, 3] },
              assignee: {
                type: ['string', 'null'],
                description: 'workers.source_id; null clears the assignee.',
              },
            },
          },
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: { type: 'object' },
          description: 'Alias for updates.',
        },
      },
    },
  },
  {
    name: 'get_subtasks',
    description:
      'List subtasks of one parent task or up to 50 parents in one call (task_ids, partial success per parent). ' +
      'Read-only, no quota cost.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        task_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 50,
        },
      },
    },
  },
  {
    name: 'move_task',
    description: 'Move a task to another column (optimistic locking via version).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        target_column: { type: 'string', enum: ['backlog', 'in_progress', 'review', 'done'] },
        version: { type: 'number' },
        reason: { type: 'string' },
        claim: { type: 'boolean' },
      },
      required: ['task_id', 'target_column', 'version'],
    },
  },
  {
    name: 'escalate_task',
    description: 'Escalate a task to a human (needs_human=true).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        reason: {
          type: 'string',
          enum: ['insufficient_context', 'conflicting_requirements', 'blocked_by', 'out_of_scope'],
        },
        suggested_action: { type: 'string' },
      },
      required: ['task_id', 'reason'],
    },
  },
  {
    name: 'handoff_task',
    description: 'Hand off a task to another agent with mandatory notes.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        target_agent: { type: 'string' },
        handoff_notes: { type: 'string', maxLength: 1000 },
        move_to_column: { type: 'string' },
      },
      required: ['task_id', 'target_agent', 'handoff_notes'],
    },
  },
  {
    name: 'send_message_to_chat',
    description:
      'Send a Telegram message to a linked chat (max 4096 chars) with optional file attachments and an optional task link. ' +
      'attachments: array of {filename, content_base64, caption?} — max 5 files, ≤2MB base64 each, ≤3MB total, MIME whitelist. ' +
      'task_id: when provided, adds an inline «Обсудить задачу» button deep-linking to the task comments tab.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'number' },
        text: { type: 'string', maxLength: 4096 },
        parse_mode: { type: 'string', enum: ['HTML', 'MarkdownV2'] },
        task_id: { type: 'string', description: 'UUID of the related task (adds inline button).' },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string' },
              content_base64: { type: 'string' },
              caption: { type: 'string' },
            },
            required: ['filename', 'content_base64'],
            additionalProperties: false,
          },
          maxItems: 5,
        },
      },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'get_task_context',
    description:
      'Full task context: history, agent events, memory, docs, subgraph, attachments. ' +
      'Optional flags to trim payload: include_workspace_context / include_memory_summary (default true — pass false for per-task calls, fetch those once at session start), events_limit (default 20). ' +
      'include_attachments (default false) — when true, returns task attachments metadata + signed download URLs. ' +
      'include_docs (default false) — when true, runs Doc RAG and returns relevant_docs; it is the most expensive block, so ask for it only when you need the board documents.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        include_workspace_context: { type: 'boolean' },
        include_memory_summary: { type: 'boolean' },
        events_limit: { type: 'number', maximum: 20 },
        include_attachments: { type: 'boolean' },
        include_docs: { type: 'boolean' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'get_task_comments',
    description:
      'Read the task comments feed (durable comments + column history + recent agent events). ' +
      'Use to check for new human comments on your task during duty poll (keyset-paginated). Read-only, no quota cost.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        cursor_created: {
          type: 'string',
          description: 'ISO timestamp cursor (feed is DESC) — pass from last item.created_at.',
        },
        cursor_id: { type: 'string' },
        limit: { type: 'number', maximum: 100 },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'add_relation',
    description:
      'Link two tasks with an explicit blocks relation. direction = "blocked_by": task_id waits for related_task_id; ' +
      '"blocks": task_id blocks related_task_id. The agent must be the creator or assignee of BOTH tasks ' +
      '(and the user who issued the API key must be allowed to edit both). Refused while an execution is open on either task. ' +
      'Calling it again with the same pair is safe: returns already_exists = true without a second mutation. Costs one mutation of the daily quota.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        related_task_id: { type: 'string' },
        direction: { type: 'string', enum: ['blocked_by', 'blocks'] },
      },
      required: ['task_id', 'related_task_id', 'direction'],
    },
  },
  {
    name: 'remove_relation',
    description:
      'Remove a blocks relation created by THIS agent (symmetric with add_relation: same task_id / related_task_id / direction). ' +
      'A relation created by a human, or with unknown authorship, cannot be removed by an agent (403 relation_not_owned). ' +
      'Refused while an execution is open on either task. Removing an already-removed relation returns already_removed = true. Costs one mutation of the daily quota.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        related_task_id: { type: 'string' },
        direction: { type: 'string', enum: ['blocked_by', 'blocks'] },
      },
      required: ['task_id', 'related_task_id', 'direction'],
    },
  },
  {
    name: 'add_comment',
    description:
      'Add a comment to a task (1..2000 characters). Allowed when the agent created the task or is its assignee. ' +
      'Free: no quota cost, no rate limit. The comment appears in the task comments feed (get_task_comments).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        body: { type: 'string', maxLength: 2000 },
      },
      required: ['task_id', 'body'],
    },
  },
  {
    name: 'search_docs',
    description:
      'Search workspace documents (markdown/text knowledge base) by exact terms, identifiers, headings and fuzzy matches. ' +
      'Read-only, no quota; local lexical search without external embeddings. ' +
      'Returns snippets with document_id and section; use get_doc to read the matched document.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 300 },
        document_id: { type: 'string', description: 'Optional document UUID to search only inside it.' },
        limit: { type: 'number', minimum: 1, maximum: 20 },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_doc',
    description:
      'Read a workspace document by UUID: metadata plus ordered chunks/sections with pagination. ' +
      'Use next_cursor from the previous response while truncated is true. Read-only, no quota.',
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string' },
        cursor: { type: 'string', description: 'next_cursor from the previous call' },
        limit: { type: 'number', minimum: 1, maximum: 10 },
      },
      required: ['document_id'],
    },
  },
  {
    name: 'attach_task_file',
    description:
      'Attach a small UTF-8 text file (.md, .csv or .txt, max 512 KB) to a task. ' +
      'Allowed when the agent created the task or is its assignee; max 5 attachments per task; duplicate filenames rejected. ' +
      'Stored in task_attachments (source=mcp), visible in the task UI and via get_task_context(include_attachments=true). Costs one board quota unit.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        filename: { type: 'string', maxLength: 120, description: 'Filename ending with .md, .csv or .txt' },
        content: { type: 'string', maxLength: 524288, description: 'UTF-8 text content (max 512 KB)' },
      },
      required: ['task_id', 'filename', 'content'],
    },
  },
  {
    name: 'update_doc_section',
    description:
      'Add or replace a short section in an existing workspace KB markdown document. ' +
      'First call get_doc to get the document checksum and section headings. ' +
      'heading is "Section" for a ## heading or "Parent > Child" for a ### inside it; mode=append adds to the section (creates a new ## section if missing), mode=replace replaces the section body. ' +
      'content is concise markdown (max 4096 bytes) without # or ## headings. ' +
      'Pass document_id + expected_checksum for an existing document. Omit document_id only to bootstrap the single board history.md when the workspace has no documents yet. ' +
      'Reindexing runs asynchronously via doc-process; costs one board quota unit.',
    inputSchema: {
      type: 'object',
      properties: {
        document_id: {
          type: 'string',
          description: 'Document UUID. Omit only to bootstrap the board history.md when the workspace has no documents.',
        },
        heading: { type: 'string', maxLength: 120, description: 'Heading text (## section) or path "Parent > Child"' },
        mode: { type: 'string', enum: ['append', 'replace'] },
        content: { type: 'string', maxLength: 4096, description: 'Short markdown section content (UTF-8, max 4096 bytes)' },
        expected_checksum: {
          type: 'string',
          description: 'SHA-256 checksum from get_doc; required when document_id is provided',
        },
      },
      required: ['heading', 'mode', 'content'],
    },
  },
  {
    name: 'get_agent_status',
    description:
      'Read-only: how much of the daily AI quota is left. Two independent counters — ' +
      'work (create_task, move_task, escalate_task, handoff_task) and board (update_task, ' +
      'delete_task, add_relation, remove_relation) — each with used / max / ' +
      'remaining, the UTC reset time, and the tools that count against it.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ops_lease',
    description:
      'Lease at most one ready task execution for this agent (Arch 0.9 work unit). ' +
      'Returns the execution (execution_id, runtime_id echo, receipt, lease_expires_at, task payload) or { execution: null } when the queue is empty. ' +
      'Billed against the mutation quota (fail-closed). Fencing: keep execution_id + runtime_id and pass them to heartbeat/terminal/ack/nack.',
    inputSchema: {
      type: 'object',
      properties: {
        runtime_id: {
          type: 'string',
          description: 'UUID of this runtime session; regenerated on restart (fencing).',
        },
      },
      required: ['runtime_id'],
    },
  },
  {
    name: 'ops_heartbeat',
    description:
      'Renew the lease on a running execution (extends lease_expires_at). ' +
      'Call periodically during long work; expired leases are reaped and retried.',
    inputSchema: {
      type: 'object',
      properties: {
        execution_id: { type: 'string', description: 'UUID of the leased execution.' },
        runtime_id: { type: 'string', description: 'UUID of this runtime session (fencing).' },
      },
      required: ['execution_id', 'runtime_id'],
    },
  },
  {
    name: 'ops_terminal',
    description:
      'Fenced completion of an execution: outcome = review | escalate | handoff. ' +
      'This is the ONLY way an agent finishes work in 0.9 — never use move_task for your own task (INV 4). ' +
      'Returns a receipt required by ops_ack. ' +
      'Optional attachments: array of {filename, content_base64, caption?} — files are stored to task attachments and sent to Telegram with the task card (max 5 files, ≤2MB base64 each, ≤3MB total).',
    inputSchema: {
      type: 'object',
      properties: {
        execution_id: { type: 'string', description: 'UUID of the leased execution.' },
        runtime_id: { type: 'string', description: 'UUID of this runtime session (fencing).' },
        task_id: { type: 'string', description: 'UUID of the leased task.' },
        task_version: { type: 'integer', description: 'CAS version of the task (from the lease).' },
        outcome: { type: 'string', enum: ['review', 'escalate', 'handoff'] },
        summary: { type: 'string' },
        metadata: { type: 'object' },
        next_owner: { type: 'string', description: 'Agent name for handoff outcome.' },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string' },
              content_base64: { type: 'string' },
              caption: { type: 'string' },
            },
            required: ['filename', 'content_base64'],
            additionalProperties: false,
          },
          maxItems: 5,
        },
      },
      required: ['execution_id', 'runtime_id', 'task_id', 'task_version', 'outcome'],
    },
  },
  {
    name: 'ops_ack',
    description:
      'Confirm delivery/accept of the terminal result (two-phase delivery). ' +
      'Requires the receipt from ops_terminal; 409 terminal_required if no terminal happened yet.',
    inputSchema: {
      type: 'object',
      properties: {
        execution_id: { type: 'string', description: 'UUID of the leased execution.' },
        runtime_id: { type: 'string', description: 'UUID of this runtime session (fencing).' },
        receipt: { type: 'string', description: 'Receipt returned by ops_terminal.' },
      },
      required: ['execution_id', 'runtime_id', 'receipt'],
    },
  },
  {
    name: 'ops_nack',
    description:
      'Report a delivery/accept failure (not a business terminal). ' +
      'unsupported_task escalates; other reasons requeue the task under max_attempts.',
    inputSchema: {
      type: 'object',
      properties: {
        execution_id: { type: 'string', description: 'UUID of the leased execution.' },
        runtime_id: { type: 'string', description: 'UUID of this runtime session (fencing).' },
        receipt: { type: 'string', description: 'Receipt from the lease.' },
        reason: {
          type: 'string',
          enum: ['unsupported_task', 'runtime_busy', 'dependency_unavailable', 'transient_error', 'other'],
        },
        detail: { type: 'string' },
      },
      required: ['execution_id', 'runtime_id', 'receipt', 'reason'],
    },
  },
  {
    name: 'delete_task',
    description:
      'Permanently delete a task. IRREVERSIBLE — undo cannot restore it. ' +
      'Requires version (optimistic locking). Allowed only for tasks the agent created itself ' +
      '(assignees may edit and move, but never delete — same rule as the UI). ' +
      'Escalated tasks (needs_human) are frozen. ' +
      'Refused with 409 task_has_human_activity when the task carries human work: comments, attachments, ' +
      'subtasks or relations created by someone else. Subtasks and relations created by this agent are removed with it.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        version: { type: 'number', description: 'Current task version (CAS).' },
      },
      required: ['task_id', 'version'],
    },
  },
  {
    name: 'undo',
    description: 'Undo a previous agent event by event_id.',
    inputSchema: {
      type: 'object',
      properties: { event_id: { type: 'string' } },
      required: ['event_id'],
    },
  },
] as const;

/**
 * Сборка описания инструментов: к определению добавляются аннотации
 * (readOnlyHint / destructiveHint / idempotentHint) и схема ответа
 * (outputSchema), если она объявлена.
 */
const IDEMPOTENCY_KEY_PROPERTY = {
  type: 'string',
  maxLength: 200,
  description:
    'Optional key that makes this call safe to retry: repeating it with the same key returns the first result instead of applying the change twice. ' +
    'The same key with different arguments is rejected.',
};

const DRY_RUN_PROPERTY = {
  type: 'boolean',
  description:
    'Validate arguments, permissions and guards and return a preview of what would be written without writing to the DB, bumping version, spending quota, or storing idempotency keys.',
};

const TOOLS = TOOL_DEFINITIONS.map((tool) => {
  const properties: Record<string, unknown> = {
    ...(tool.inputSchema.properties as Record<string, unknown>),
  };
  if (IDEMPOTENCY_SUPPORTED_TOOLS.has(tool.name)) {
    properties.idempotency_key = IDEMPOTENCY_KEY_PROPERTY;
  }
  if (DRY_RUN_SUPPORTED_TOOLS.has(tool.name)) {
    properties.dry_run = DRY_RUN_PROPERTY;
  }
  const inputSchema = { ...tool.inputSchema, properties };

  return {
    ...tool,
    inputSchema,
    annotations: TOOL_ANNOTATIONS[tool.name] ?? {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    ...(TOOL_OUTPUT_SCHEMAS[tool.name]
      ? { outputSchema: TOOL_OUTPUT_SCHEMAS[tool.name] }
      : {}),
  };
});

/**
 * Схемы аргументов инструментов — по ним аргументы проверяются ДО вызова
 * домена (contract §4.1): объявленная схема и поведение инструмента не
 * должны расходиться. Берём схему из TOOLS, чтобы в проверку попадал и
 * объявленный ключ идемпотентности.
 */
const TOOL_INPUT_SCHEMAS = new Map<string, Record<string, unknown>>(
  TOOLS.map((tool) => [
    tool.name,
    tool.inputSchema as unknown as Record<string, unknown>,
  ])
);

// ============================================================================
// Dispatch
// ============================================================================

type JsonRpcId = string | number | null;

interface RpcResponseOptions {
  /** HTTP-статус ответа (по умолчанию 200). */
  status?: number;
  /** Дополнительные заголовки (Retry-After, MCP-Protocol-Version). */
  headers?: Record<string, string>;
}

function rpcResult(
  id: JsonRpcId,
  result: unknown,
  opts?: RpcResponseOptions
) {
  return Response.json(
    { jsonrpc: '2.0', id, result },
    { status: opts?.status ?? 200, headers: opts?.headers }
  );
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
  opts?: RpcResponseOptions
) {
  return Response.json(
    {
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    },
    { status: opts?.status ?? 200, headers: opts?.headers }
  );
}

/**
 * Единый конверт ошибок класса invalid_params (неизвестный инструмент,
 * отсутствующий name, неверные аргументы): JSON-RPC -32602 + HTTP 400 +
 * data.type/http_status/issues. Раньше неизвестный инструмент уходил
 * -32000 с HTTP 200 через общий catch — клиент видел два разных конверта
 * для одной и той же категории ошибок.
 */
function invalidParamsResponse(
  id: JsonRpcId,
  message: string,
  issues: string[],
  headers?: Record<string, string>
) {
  const policy = errorPolicyFor('invalid_params', 400);
  return rpcError(
    id,
    -32602,
    message,
    {
      type: 'invalid_params',
      http_status: 400,
      retryable: policy.retryable,
      suggested_action: policy.suggested_action,
      issues,
    },
    { status: 400, headers }
  );
}

/**
 * Ошибка домена в JSON-RPC-конверте.
 *
 * 429 — единственный случай, который уходит HTTP-статусом 429 с заголовком
 * `Retry-After`: клиент обязан подождать и повторить, а не считать это
 * поломкой протокола. Остальные ошибки домена остаются в теле ответа с
 * HTTP 200 — так же, как раньше.
 */
function domainErrorData(err: DomainError): Record<string, unknown> {
  const body = err.toBody();
  return {
    type: body.type,
    http_status: body.code,
    retryable: body.retryable,
    suggested_action: body.suggested_action,
    ...(body.data ?? {}),
  };
}

function domainErrorResponse(
  id: JsonRpcId,
  err: DomainError,
  headers?: Record<string, string>
) {
  const data = domainErrorData(err);
  if (err.code === 429) {
    return rpcError(id, -32000, err.message, data, {
      status: 429,
      headers: {
        ...headers,
        'Retry-After': String(err.retryAfterSeconds ?? 60),
      },
    });
  }
  return rpcError(id, -32000, err.message, data, { headers });
}

/**
 * Ошибки уровня доступа/конфигурации: клиент обязан исправить их сам
 * (неверный ключ, чужой workspace, инструмент не разрешён, кривые аргументы).
 * Такие ошибки остаются JSON-RPC-ошибками — по спеке это протокольные сбои.
 */
const PROTOCOL_ERROR_TYPES = new Set([
  'unauthorized',
  'forbidden',
  'agent_not_allowed',
  'tool_not_permitted',
  'invalid_params',
]);

/** Ошибка выполнения инструмента (бизнес-логика) — это не сбой протокола. */
function isToolExecutionError(type: string): boolean {
  return !PROTOCOL_ERROR_TYPES.has(type);
}

/**
 * Ошибка выполнения инструмента отдаётся результатом с `isError: true`
 * (спецификация MCP): модель читает текст ошибки и может поправить вызов,
 * а не считает его поломкой транспорта. structuredContent здесь нет намеренно:
 * объявленная outputSchema описывает успешный ответ.
 */
function toolErrorResult(id: JsonRpcId, err: DomainError) {
  const body = err.toBody();
  const details: Record<string, unknown> = {
    code: body.code,
    type: body.type,
    retryable: body.retryable,
    suggested_action: body.suggested_action,
  };
  if (body.data) details.data = body.data;
  return rpcResult(id, {
    content: [
      { type: 'text', text: `${body.type}: ${body.message}\n${JSON.stringify(details)}` },
    ],
    isError: true,
  });
}

/**
 * Ops tools (Arch 0.9): identity is the KEY identity (INV 9 / ADR R2).
 * The X-Agent-Name header is already required by assertAgentRequest; here we
 * additionally assert it matches the key — mismatch would be 403 in REST too.
 */
function opsCtx(ctx: AgentRequestContext): OpsRequestContext {
  if (ctx.agentName !== ctx.keyAgentName) {
    throw new DomainError(
      403,
      'agent_not_allowed',
      'agent_name does not match the key identity.'
    );
  }
  return { workspaceId: ctx.workspaceId, agentName: ctx.keyAgentName };
}

async function dispatchTool(
  ctx: AgentRequestContext,
  toolName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const base = { key: ctx, agentName: ctx.agentName };

  switch (toolName) {
    case 'get_tasks_by_column':
      return getTasksByColumn({
        ...base,
        column: args.column as never,
        limit: args.limit as number | undefined,
        assigned_to_me: args.assigned_to_me as boolean | undefined,
        sort_by_blocking_value: args.sort_by_blocking_value as boolean | undefined,
        cursor: args.cursor as string | undefined,
        fields: args.fields as string[] | undefined,
      });
    case 'find_tasks':
      return findTasks({
        ...base,
        query: args.query as string,
        include_subtasks: args.include_subtasks as boolean | undefined,
        column: args.column as never,
        limit: args.limit as number | undefined,
        cursor: args.cursor as string | undefined,
        fields: args.fields as string[] | undefined,
      });
    case 'get_workspace_settings':
      return getWorkspaceSettings(base);
    case 'create_task':
      return createTask({
        ...base,
        title: args.title as string,
        description: args.description as string | undefined,
        column: args.column as never,
        assignee: args.assignee as string | undefined,
        tags: args.tags as string[] | undefined,
        deadline: args.deadline as string | undefined,
        priority: args.priority as never,
        complexity: args.complexity as 1 | 2 | 3 | undefined,
        blocked_by: args.blocked_by as string | undefined,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'create_tasks':
      return createTasks({
        ...base,
        tasks: args.tasks as never,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'update_task':
      return updateTask({
        ...base,
        task_id: args.task_id as string,
        version: args.version as number,
        title: args.title as string | undefined,
        description: args.description as string | undefined,
        priority: args.priority as never,
        deadline: args.deadline as string | null | undefined,
        tags: args.tags as string[] | undefined,
        complexity: args.complexity as 1 | 2 | 3 | undefined,
        assignee: args.assignee as string | null | undefined,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'update_tasks':
      return updateTasks({
        ...base,
        updates: (args.updates ?? args.tasks) as never,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'get_subtasks':
      return getSubtasks({
        ...base,
        task_id: args.task_id as string | undefined,
        task_ids: args.task_ids as string[] | undefined,
      });
    case 'move_task':
      return moveTask({
        ...base,
        task_id: args.task_id as string,
        target_column: args.target_column as never,
        version: args.version as number,
        reason: args.reason as string | undefined,
        claim: args.claim as boolean | undefined,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'escalate_task':
      return escalateTask({
        ...base,
        task_id: args.task_id as string,
        reason: args.reason as never,
        suggested_action: args.suggested_action as string | undefined,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'handoff_task':
      return handoffTask({
        ...base,
        task_id: args.task_id as string,
        target_agent: args.target_agent as string,
        handoff_notes: args.handoff_notes as string,
        move_to_column: args.move_to_column as string | undefined,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'send_message_to_chat':
      return sendMessageToChat({
        ...base,
        chat_id: args.chat_id as number,
        text: args.text as string,
        parse_mode: args.parse_mode as 'HTML' | 'MarkdownV2' | undefined,
        task_id: args.task_id as string | undefined,
        attachments: args.attachments as
          | Array<{
              filename: string;
              content_base64: string;
              caption?: string;
            }>
          | undefined,
      });
    case 'get_task_context':
      return getTaskContext({
        ...base,
        task_id: args.task_id as string,
        include_workspace_context: args.include_workspace_context as
          | boolean
          | undefined,
        include_memory_summary: args.include_memory_summary as
          | boolean
          | undefined,
        events_limit: args.events_limit as number | undefined,
        include_attachments: args.include_attachments as boolean | undefined,
        include_docs: args.include_docs as boolean | undefined,
      });
    case 'get_task_comments':
      return getTaskComments({
        ...base,
        task_id: args.task_id as string,
        cursor_created: args.cursor_created as string | undefined,
        cursor_id: args.cursor_id as string | undefined,
        limit: args.limit as number | undefined,
      });
    case 'add_relation':
      return addRelation({
        ...base,
        task_id: args.task_id as string,
        related_task_id: args.related_task_id as string,
        direction: args.direction as 'blocked_by' | 'blocks',
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'remove_relation':
      return removeRelation({
        ...base,
        task_id: args.task_id as string,
        related_task_id: args.related_task_id as string,
        direction: args.direction as 'blocked_by' | 'blocks',
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'add_comment':
      return addComment({
        ...base,
        task_id: args.task_id as string,
        body: args.body as string,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'get_agent_status':
      return getAgentStatus(base);
    case 'ops_lease':
      return opsLeaseCore(opsCtx(ctx), args);
    case 'ops_heartbeat':
      return opsHeartbeatCore(opsCtx(ctx), args.execution_id as string, args);
    case 'ops_terminal':
      return opsTerminalCore(opsCtx(ctx), args.execution_id as string, args);
    case 'ops_ack':
      return opsAckCore(opsCtx(ctx), args.execution_id as string, args);
    case 'ops_nack':
      return opsNackCore(opsCtx(ctx), args.execution_id as string, args);
    case 'search_docs':
      return searchDocs({
        ...base,
        query: args.query as string,
        limit: args.limit as number | undefined,
        document_id: args.document_id as string | undefined,
      });
    case 'get_doc':
      return getDoc({
        ...base,
        document_id: args.document_id as string,
        cursor: args.cursor as string | undefined,
        limit: args.limit as number | undefined,
      });
    case 'attach_task_file':
      return attachTaskFile({
        ...base,
        task_id: args.task_id as string,
        filename: args.filename as string,
        content: args.content as string,
      });
    case 'update_doc_section':
      return updateDocSection({
        ...base,
        document_id: args.document_id as string | null | undefined,
        heading: args.heading as string,
        mode: args.mode as 'append' | 'replace',
        content: args.content as string,
        expected_checksum: args.expected_checksum as string | undefined,
      });
    case 'delete_task':
      return deleteTask({
        ...base,
        task_id: args.task_id as string,
        version: args.version as number,
        dry_run: args.dry_run as boolean | undefined,
      });
    case 'undo':
      return undo({ ...base, event_id: args.event_id as string });
    default:
      throw invalidParams(`Unknown tool: ${toolName}`);
  }
}

// ============================================================================
// POST — JSON-RPC handler
// ============================================================================

export async function POST(req: Request) {
  // 1. Версия протокола (contract §2.4). Клиент объявляет её заголовком
  //    MCP-Protocol-Version; неподдерживаемая версия — HTTP 400 со списком
  //    поддерживаемых, чтобы клиент переключился сам.
  const protocol = negotiateProtocolVersion(
    req.headers.get('mcp-protocol-version')
  );
  if (!protocol.supported) {
    return rpcError(
      null,
      -32600,
      `Unsupported protocol version: ${protocol.requested}.`,
      {
        requested: protocol.requested,
        supported: [...SUPPORTED_PROTOCOL_VERSIONS],
      },
      { status: 400 }
    );
  }
  const protocolHeaders = { 'MCP-Protocol-Version': protocol.version };

  // 2. Лимит размера тела (contract §2.4): слишком большой запрос
  //    отклоняется ДО разбора JSON.
  const maxBytes = maxRequestBodyBytes();
  const tooLarge = () => {
    const policy = errorPolicyFor('payload_too_large', 413);
    return rpcError(
      null,
      -32600,
      'Request body is too large.',
      {
        type: 'payload_too_large',
        http_status: 413,
        retryable: policy.retryable,
        suggested_action: policy.suggested_action,
        limit_bytes: maxBytes,
      },
      { status: 413, headers: protocolHeaders }
    );
  };

  const declared = declaredBodySize(req.headers);
  if (declared !== null && declared > maxBytes) {
    return tooLarge();
  }
  const rawBody = await req.text();
  if (byteLength(rawBody) > maxBytes) {
    return tooLarge();
  }

  let msg: {
    jsonrpc?: string;
    id?: JsonRpcId;
    method?: string;
    params?: Record<string, unknown>;
  };
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON-RPC request must be an object');
    }
    msg = parsed;
  } catch {
    return rpcError(null, -32700, 'Parse error', undefined, {
      headers: protocolHeaders,
    });
  }

  const id = msg.id ?? null;
  const method = msg.method ?? '';

  // DNS rebinding (спецификация MCP): браузерный клиент должен прийти из
  // списка доверенных Origin. Клиенты без Origin (наш рантайм) пропускаются.
  try {
    assertAllowedOrigin(req.headers);
  } catch (originErr) {
    const originDomainErr = toDomainError(originErr);
    return Response.json(
      {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: originDomainErr.message,
          data: domainErrorData(originDomainErr),
        },
      },
      { status: 403, headers: protocolHeaders },
    );
  }

  // Notifications (no id) → accept silently
  if (msg.id === undefined || msg.id === null) {
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return new Response(null, { status: 202, headers: protocolHeaders });
    }
    return rpcError(id, -32601, 'Method not found', undefined, {
      headers: protocolHeaders,
    });
  }

  switch (method) {
    case 'initialize': {
      // Спецификация MCP: версия рукопожатия приходит в params.protocolVersion;
      // заголовок MCP-Protocol-Version остаётся запасным вариантом для старых
      // клиентов и для последующих запросов (сервер stateless).
      const initProtocol = negotiateInitializeProtocol(
        protocol,
        msg.params?.protocolVersion
      );
      return rpcResult(
        id,
        {
          protocolVersion: initProtocol.version,
          capabilities: { tools: {} },
          serverInfo: { name: 'onitask', version: '0.9.0' },
        },
        { headers: { 'MCP-Protocol-Version': initProtocol.version } }
      );
    }

    case 'ping':
      return rpcResult(id, {}, { headers: protocolHeaders });

    case 'tools/list':
      return rpcResult(id, { tools: TOOLS }, { headers: protocolHeaders });

    case 'tools/call': {
      const toolName = msg.params?.name as string | undefined;
      if (!toolName) {
        return invalidParamsResponse(
          id,
          'params.name is required',
          ['name: params.name is required'],
          protocolHeaders
        );
      }
      const args =
        (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};

      try {
        // agent_name for MCP transport comes from X-Agent-Name header
        // (fallback: arguments.agent_name for REST-style clients).
        const headerAgent = req.headers.get('x-agent-name')?.trim();
        const body = {
          ...args,
          agent_name: headerAgent || (args.agent_name as string | undefined),
        };

        const rawKey = bearerFromHeaders(req.headers);
        const ctx = await assertAgentRequest({
          rawKey,
          body,
          toolName,
        });

        // Валидация аргументов по объявленной inputSchema ДО домена:
        // клиент получает 400 invalid_params с указанием конкретного
        // аргумента, а не доменную ошибку после половины работы.
        const inputSchema = TOOL_INPUT_SCHEMAS.get(toolName);
        const issues = validateToolArguments(inputSchema, args);
        if (issues.length > 0) {
          return invalidParamsResponse(
            id,
            `Invalid arguments for ${toolName}.`,
            issues.map((issue) => `${issue.path}: ${issue.message}`),
            protocolHeaders
          );
        }

        if (
          TOOL_INPUT_SCHEMAS.has(toolName) &&
          args.dry_run !== undefined &&
          !DRY_RUN_SUPPORTED_TOOLS.has(toolName)
        ) {
          return invalidParamsResponse(
            id,
            `dry_run is not supported by '${toolName}'.`,
            [`dry_run: dry_run is not supported by '${toolName}'`],
            protocolHeaders
          );
        }

        // INV-04 zero-config onboarding: the authenticated agent's worker
        // materializes on EVERY tool call — a brand-new key is visible on the
        // board from its very first call (incl. ops_lease and reads).
        // Fail-open: onboarding failure is logged but never fails the request.
        try {
          await resolveAgentWorkerId(ctx.agentName, ctx.workspaceId);
        } catch (onboardingErr) {
          console.error('agent worker onboarding failed:', onboardingErr);
        }

        const startedAt = Date.now();
        try {
          // Неизвестный инструмент отклоняем до идемпотентности/домена, но
          // внутри try — чтобы вызов попал в журнал agent_tool_usage (finally).
          if (!TOOL_INPUT_SCHEMAS.has(toolName)) {
            return invalidParamsResponse(
              id,
              `Unknown tool: ${toolName}`,
              [`name: Unknown tool: ${toolName}`],
              protocolHeaders
            );
          }

          // Идемпотентность (MCP §4.13): повтор с тем же idempotency_key
          // возвращает результат первого вызова и НЕ выполняет мутацию.
          const { result } = await runIdempotentTool({
            workspaceId: ctx.workspaceId,
            agentName: ctx.agentName,
            tool: toolName,
            args,
            run: () => dispatchTool(ctx, toolName, args),
          });

          if (
            result &&
            typeof result === 'object' &&
            'success' in result &&
            (result as { success: boolean }).success === false
          ) {
            const domainErr = domainErrorFromBody(
              (result as unknown as { error: unknown }).error
            );
            if (domainErr.code === 429) {
              return domainErrorResponse(
                id,
                new DomainError(429, domainErr.type, domainErr.message, 60, {
                  data: domainErr.data,
                  retryable: domainErr.retryable,
                  suggestedAction: domainErr.suggestedAction,
                }),
                protocolHeaders
              );
            }
            return toolErrorResult(id, domainErr);
          }

          // Формат ответа зависит от согласованной версии: 2025-03-26 читает
          // content[0].text, 2025-06-18 — structuredContent (без дублирования
          // payload в двух полях). Инструменты без outputSchema остаются
          // текстовыми, чтобы не отдавать невалидируемые structured данные.
          return rpcResult(
            id,
            formatToolCallResult(
              result,
              protocol.version,
              Boolean(TOOL_OUTPUT_SCHEMAS[toolName])
            ),
            { headers: protocolHeaders }
          );
        } catch (err) {
          // Arch 0.9 ops errors: same envelope as the Ops REST API (contract 02)
          // — type = machine code, http_status = REST status.
          if (err instanceof OpsApiError) {
            const opsData =
              err.details && Object.keys(err.details).length > 0
                ? err.details
                : undefined;
            const opsDomain = new DomainError(
              err.status,
              err.code,
              err.message,
              err.status === 429 ? 60 : undefined,
              { data: opsData }
            );
            if (err.status === 429) {
              return domainErrorResponse(id, opsDomain, protocolHeaders);
            }
            if (err.code === 'invalid_params') {
              return invalidParamsResponse(id, err.message, [], protocolHeaders);
            }
            if (isToolExecutionError(err.code)) {
              return toolErrorResult(id, opsDomain);
            }
            return rpcError(id, -32000, err.message, domainErrorData(opsDomain), {
              headers: protocolHeaders,
            });
          }
          const domainErr = toDomainError(err);
          if (domainErr.code === 429) {
            return domainErrorResponse(id, domainErr, protocolHeaders);
          }
          if (domainErr.type === 'invalid_params') {
            return invalidParamsResponse(id, domainErr.message, [], protocolHeaders);
          }
          if (isToolExecutionError(domainErr.type)) {
            return toolErrorResult(id, domainErr);
          }
          return rpcError(
            id,
            -32000,
            domainErr.message,
            domainErrorData(domainErr),
            { headers: protocolHeaders }
          );
        } finally {
          // Журнал вызовов (миграция 156): одна строка на каждый вызов,
          // включая read-only и упавшие в домене — пишем в finally, чтобы
          // поймать и их. duration_ms — сколько занял весь вызов.
          await recordToolUsage({
            workspaceId: ctx.workspaceId,
            agentName: ctx.agentName,
            tool: toolName,
            transport: 'mcp',
            duration_ms: Date.now() - startedAt,
          });
        }
      } catch (authErr) {
        // Ошибки аутентификации и доступа — протокольные: клиент обязан
        // исправить конфигурацию (ключ, Origin, allowed_tools), поэтому это
        // JSON-RPC-ошибка, а не результат инструмента с isError.
        const authDomainErr = toDomainError(authErr);
        if (authDomainErr.code === 429) {
          return domainErrorResponse(id, authDomainErr, protocolHeaders);
        }
        if (
          authDomainErr.type === 'invalid_params' ||
          (authDomainErr.type === 'tool_not_permitted' &&
            !TOOL_INPUT_SCHEMAS.has(toolName))
        ) {
          const isUnknownTool = authDomainErr.type === 'tool_not_permitted';
          return invalidParamsResponse(
            id,
            isUnknownTool ? `Unknown tool: ${toolName}` : authDomainErr.message,
            isUnknownTool ? [`name: Unknown tool: ${toolName}`] : [],
            protocolHeaders
          );
        }
        return rpcError(
          id,
          -32000,
          authDomainErr.message,
          domainErrorData(authDomainErr),
          { headers: protocolHeaders }
        );
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${method}`, undefined, {
        headers: protocolHeaders,
      });
  }
}

// ============================================================================
// GET / DELETE — stateless server: no SSE stream, no session termination
// ============================================================================

export async function GET() {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'GET not supported (stateless server)' } }),
    { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } }
  );
}

export async function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: 'POST' } });
}