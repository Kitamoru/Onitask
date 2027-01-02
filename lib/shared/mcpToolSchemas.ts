import { DRY_RUN_SUPPORTED_TOOLS } from './dryRun';

/**
 * Аннотации и схемы ответов инструментов MCP (2025-03-26 / 2025-06-18).
 *
 * · `annotations` (readOnlyHint / destructiveHint / idempotentHint) — клиент
 *   решает, спрашивать ли подтверждение у человека и можно ли повторять вызов;
 * · `outputSchema` — машинно-проверяемая форма ответа: в ревизии 2025-06-18
 *   вместе с `structuredContent` клиент может разобрать результат без угадывания.
 *
 * Схемы описывают ЯДРО ответа (обязательные поля), а не весь набор: лишние
 * поля в structuredContent допустимы, поэтому схема не ломается, когда домен
 * добавляет новые поля. Схемы объявлены для всех инструментов; если новый
 * инструмент временно без схемы — сервер отдаст его текстом (content[0].text).
 */

export interface McpToolAnnotations {
  /** Инструмент ничего не меняет. */
  readOnlyHint?: boolean;
  /** Инструмент может необратимо удалить данные. */
  destructiveHint?: boolean;
  /** Повторный вызов с теми же аргументами безопасен. */
  idempotentHint?: boolean;
}

export interface McpJsonSchema {
  type: string | string[];
  description?: string;
  properties?: Record<string, unknown>;
  items?: unknown;
  required?: string[];
  enum?: unknown[];
  additionalProperties?: boolean;
  anyOf?: McpJsonSchema[];
}

const TASK_PREVIEW_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    column: { type: 'string' },
    assigned_to: { type: ['string', 'null'] },
    reviewer_id: { type: ['string', 'null'] },
    version: { type: 'number' },
    is_inbox: { type: 'boolean' },
    is_blocked: { type: 'boolean' },
    full_id: { type: 'string' },
    task_number: { type: 'number' },
  },
  required: ['id', 'title', 'column', 'version', 'full_id', 'task_number'],
};

/**
 * Актуальная задача в ответе мутации (update_task / move_task).
 * Позволяет не делать отдельный get_task_context после правки.
 */
const TASK_SNAPSHOT_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    full_id: { type: ['string', 'null'] },
    title: { type: 'string' },
    column: { type: 'string' },
    version: { type: 'number' },
    priority: { type: 'string' },
    deadline: { type: ['string', 'null'] },
    tags: { type: 'array', items: { type: 'string' } },
    complexity: { type: ['number', 'null'] },
    assigned_to: { type: ['string', 'null'] },
    reviewer_id: { type: ['string', 'null'] },
    is_inbox: { type: 'boolean' },
    is_blocked: { type: 'boolean' },
    needs_human: { type: 'boolean' },
    updated_at: { type: 'string' },
  },
  required: ['id', 'title', 'column', 'version', 'priority', 'updated_at'],
};

const TASK_LIST_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    tasks: { type: 'array', items: TASK_PREVIEW_SCHEMA },
    total: { type: 'number' },
    truncated: { type: 'boolean' },
    next_cursor: { type: ['string', 'null'] },
  },
  required: ['success', 'tasks', 'total', 'truncated', 'next_cursor'],
};

const BATCH_ERROR_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    code: { type: 'number' },
    type: { type: 'string' },
    message: { type: 'string' },
    retryable: { type: 'boolean' },
    suggested_action: { type: 'string' },
    data: { type: 'object' },
  },
  required: ['code', 'type', 'message'],
};

const SUBTASK_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    parent_task_id: { type: 'string' },
    subtask_index: { type: 'number' },
    full_id: { type: ['string', 'null'] },
    title: { type: 'string' },
    description: { type: ['string', 'null'] },
    column: { type: 'string' },
    assigned_to: { type: ['string', 'null'] },
    reviewer_id: { type: ['string', 'null'] },
    deadline: { type: ['string', 'null'] },
    version: { type: 'number' },
  },
  required: ['id', 'parent_task_id', 'subtask_index', 'title', 'column', 'version'],
};

/** Задача, у которой пересчиталась блокировка после add_relation/remove_relation. */
const AFFECTED_TASK_SCHEMA: McpJsonSchema = {
  type: ['object', 'null'],
  properties: {
    id: { type: 'string' },
    is_blocked: { type: 'boolean' },
    version: { type: 'number' },
  },
  required: ['id', 'is_blocked', 'version'],
};

const SUBTASKS_BATCH_ITEM_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    task_id: { type: 'string' },
    success: { type: 'boolean' },
    subtasks: { type: 'array', items: SUBTASK_SCHEMA },
    error: BATCH_ERROR_SCHEMA,
  },
  required: ['task_id', 'success'],
};

const COMMENT_ITEM_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    item_id: { type: 'string' },
    kind: { type: 'string' },
    author_id: { type: ['string', 'null'] },
    author_name: { type: 'string' },
    author_type: { type: 'string' },
    body: { type: ['string', 'null'] },
    created_at: { type: 'string' },
    edited_at: { type: ['string', 'null'] },
    payload: { type: ['object', 'null'] },
  },
  required: [
    'item_id',
    'kind',
    'author_id',
    'author_name',
    'author_type',
    'body',
    'created_at',
    'edited_at',
    'payload',
  ],
};

const TASK_CONTEXT_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    full_id: { type: 'string' },
    task_number: { type: 'number' },
    title: { type: 'string' },
    description: { type: ['string', 'null'] },
    column: { type: 'string' },
    priority: { type: ['string', 'null'] },
    assigned_to: { type: ['string', 'null'] },
    reviewer_id: { type: ['string', 'null'] },
    is_blocked: { type: 'boolean' },
    is_inbox: { type: 'boolean' },
    needs_human: { type: 'boolean' },
    escalation_reason: { type: ['string', 'null'] },
    deadline: { type: ['string', 'null'] },
    version: { type: 'number' },
    metadata: { type: 'object' },
    moved_to_column_at: { type: ['string', 'null'] },
    ai_hint: { type: ['string', 'null'], description: 'AI-подсказка задачи из task_enrichments (null, если нет)' },
    hint_sources: {
      type: 'array',
      description: 'Детерминированные источники ai_hint (related_task/comment/doc legacy)',
      items: { type: 'object' },
    },
    enriched_at: { type: ['string', 'null'], description: 'Когда выполнялось обогащение (ISO) или null' },
  },
  required: [
    'id',
    'full_id',
    'task_number',
    'title',
    'column',
    'version',
    'metadata',
    'ai_hint',
    'hint_sources',
    'enriched_at',
  ],
};

/**
 * Аннотации по каждому инструменту.
 *
 * idempotentHint честный: повтор add_relation/remove_relation безопасен (в
 * домене уже есть already_exists / already_removed), escalate_task идемпотентен
 * (needs_human=true), ops_terminal/ops_ack идемпотентны по execution_id,
 * ops_heartbeat — повторное продление того же лиза. Остальное — нет:
 * create_task без idempotency_key создаст дубль, а update_task/move_task
 * требуют свежую version.
 *
 * Ключ идемпотентности (idempotency_key, §4.13) делает повтор безопасным для
 * инструментов записи, но hint остаётся false: ключ необязателен, и повтор
 * БЕЗ него по-прежнему меняет состояние.
 */
export const TOOL_ANNOTATIONS: Record<string, McpToolAnnotations> = {
  get_tasks_by_column: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  find_tasks: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_workspace_settings: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_task_context: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_task_comments: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_subtasks: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_agent_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  search_docs: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_doc: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  query_board_analytics: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  create_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  list_reports: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  save_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  schedule_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  list_report_schedules: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  cancel_report_schedule: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  get_task_relations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  search_workspace: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  read_task_attachment: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_sprints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_active_sprint: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_sprint_report: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  suggest_sprint_scope: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  list_calendar_events: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_calendar_connection_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  create_calendar_event: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  update_calendar_event: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  delete_calendar_event: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  update_calendar_reminder: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  list_task_templates: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  create_task_template: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  apply_task_template: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  list_recurring_tasks: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  create_recurring_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  cancel_recurring_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },

  create_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  update_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  create_tasks: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  update_tasks: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  move_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  escalate_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  handoff_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  add_relation: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  remove_relation: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  add_comment: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  send_message_to_chat: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  attach_task_file: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  update_doc_section: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },

  // ops_lease берёт задачу (создаёт execution) — это запись, а не чтение.
  ops_lease: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  ops_heartbeat: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  ops_terminal: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  ops_ack: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  ops_nack: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },

  delete_task: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  // undo откатывает прошлое действие — может удалить созданную задачу.
  undo: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
};

/**
 * Схемы ответов всех инструментов: ядро формы с обязательными полями.
 * Сложные ответы (get_task_context, get_task_comments, ops_*) описывают
 * верхнеуровневые поля и ключевые вложенные структуры; дополнительные поля
 * допустимы.
 */
const BASE_TOOL_OUTPUT_SCHEMAS: Record<string, McpJsonSchema> = {
  get_tasks_by_column: TASK_LIST_SCHEMA,
  find_tasks: TASK_LIST_SCHEMA,

  get_workspace_settings: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      settings: { type: 'object' },
      agent_active_tasks: { type: ['array', 'null'], items: TASK_PREVIEW_SCHEMA },
    },
    required: ['success', 'settings'],
  },

  get_agent_status: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      agent_name: { type: 'string' },
      quota: {
        type: 'object',
        properties: {
          work: { type: 'object' },
          board: { type: 'object' },
          resets_at: { type: 'string' },
        },
        required: ['work', 'board', 'resets_at'],
      },
      counted_tools: {
        type: 'object',
        properties: {
          work: { type: 'array', items: { type: 'string' } },
          board: { type: 'array', items: { type: 'string' } },
        },
        required: ['work', 'board'],
      },
    },
    required: ['success', 'agent_name', 'quota', 'counted_tools'],
  },

  get_subtasks: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      subtasks: { type: 'array', items: SUBTASK_SCHEMA },
      results: { type: 'array', items: SUBTASKS_BATCH_ITEM_SCHEMA },
    },
    required: ['success'],
    anyOf: [
      {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          subtasks: { type: 'array', items: SUBTASK_SCHEMA },
        },
        required: ['success', 'subtasks'],
      },
      {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          results: { type: 'array', items: SUBTASKS_BATCH_ITEM_SCHEMA },
        },
        required: ['success', 'results'],
      },
    ],
  },

  create_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          task_number: { type: 'number' },
          full_id: { type: 'string' },
          title: { type: 'string' },
          column: { type: 'string' },
          created_at: { type: 'string' },
          version: { type: 'number' },
          relation_created: { type: 'boolean' },
        },
        required: [
          'task_id',
          'task_number',
          'full_id',
          'title',
          'column',
          'created_at',
          'version',
        ],
      },
    },
    required: ['success', 'task'],
  },

  update_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task_id: { type: 'string' },
      version: { type: 'number' },
      updated_fields: { type: 'array', items: { type: 'string' } },
      updated_at: { type: 'string' },
      task: TASK_SNAPSHOT_SCHEMA,
    },
    required: ['success', 'task_id', 'version', 'updated_fields', 'updated_at', 'task'],
  },

  move_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task_id: { type: 'string' },
      new_column: { type: 'string' },
      claimed: { type: 'boolean' },
      version: { type: 'number' },
      moved_at: { type: 'string' },
      unblocked_ids: { type: 'array', items: { type: 'string' } },
      task: TASK_SNAPSHOT_SCHEMA,
    },
    required: ['success', 'task_id', 'new_column', 'version', 'moved_at', 'task'],
  },

  delete_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task_id: { type: 'string' },
      deleted_subtask_ids: { type: 'array', items: { type: 'string' } },
      deleted_relation_ids: { type: 'array', items: { type: 'string' } },
      deleted_at: { type: 'string' },
    },
    required: ['success', 'task_id', 'deleted_at'],
  },

  escalate_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task_id: { type: 'string' },
    },
    required: ['success', 'task_id'],
  },

  add_comment: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      comment: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          task_id: { type: 'string' },
          author_name: { type: 'string' },
          author_type: { type: 'string' },
          body: { type: 'string' },
          created_at: { type: 'string' },
        },
        required: ['id', 'task_id', 'author_name', 'author_type', 'body', 'created_at'],
      },
    },
    required: ['success', 'comment'],
  },

  handoff_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task_id: { type: 'string' },
      handed_off_to: { type: 'string' },
      new_column: { type: ['string', 'null'] },
      version: { type: 'number' },
    },
    required: ['success', 'task_id', 'handed_off_to', 'new_column', 'version'],
  },

  send_message_to_chat: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      message_id: { type: 'number' },
    },
    required: ['success', 'message_id'],
  },

  get_task_context: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task: TASK_CONTEXT_SCHEMA,
      column_history: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            from_column: { type: ['string', 'null'] },
            to_column: { type: 'string' },
            moved_by: { type: ['string', 'null'] },
            moved_at: { type: 'string' },
          },
          required: ['from_column', 'to_column', 'moved_by', 'moved_at'],
        },
      },
      agent_events: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            agent_name: { type: 'string' },
            summary: { type: ['string', 'null'] },
            metadata: { type: ['object', 'null'] },
            created_at: { type: 'string' },
          },
          required: ['tool', 'agent_name', 'summary', 'metadata', 'created_at'],
        },
      },
      memory_summary: { type: ['string', 'null'] },
      workspace_context: { type: ['string', 'null'] },
      relevant_docs: {
        type: ['array', 'null'],
        items: {
          type: 'object',
          properties: {
            filename: { type: 'string' },
            section: { type: 'string' },
            content: { type: 'string' },
            similarity: { type: 'number' },
          },
          required: ['filename', 'section', 'content', 'similarity'],
        },
      },
      attachments: {
        type: ['array', 'null'],
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            filename: { type: 'string' },
            mime_type: { type: 'string' },
            size_bytes: { type: 'number' },
            url: { type: ['string', 'null'] },
            created_at: { type: 'string' },
          },
          required: ['id', 'filename', 'mime_type', 'size_bytes', 'url', 'created_at'],
        },
      },
      subgraph: {
        type: ['array', 'null'],
        items: {
          type: 'object',
          properties: {
            from_task_id: { type: 'string' },
            to_task_id: { type: 'string' },
            relation_type: { type: 'string' },
            weight: { type: 'number' },
            depth: { type: 'number' },
          },
          required: ['from_task_id', 'to_task_id', 'relation_type', 'weight', 'depth'],
        },
      },
    },
    required: [
      'success',
      'task',
      'column_history',
      'agent_events',
      'memory_summary',
      'workspace_context',
      'relevant_docs',
      'attachments',
      'subgraph',
    ],
  },

  get_task_comments: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      items: { type: 'array', items: COMMENT_ITEM_SCHEMA },
    },
    required: ['success', 'items'],
  },

  add_relation: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      relation_id: { type: 'string' },
      already_exists: { type: 'boolean' },
      affected_task: AFFECTED_TASK_SCHEMA,
    },
    required: ['success', 'relation_id', 'already_exists', 'affected_task'],
  },

  remove_relation: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      relation_id: { type: ['string', 'null'] },
      already_removed: { type: 'boolean' },
      affected_task: AFFECTED_TASK_SCHEMA,
    },
    required: ['success', 'relation_id', 'already_removed', 'affected_task'],
  },

  ops_lease: {
    type: 'object',
    properties: {
      job: { type: ['object', 'null'] },
    },
    required: ['job'],
  },

  ops_heartbeat: {
    type: 'object',
    properties: {
      execution_id: { type: 'string' },
      status: { type: 'string' },
      lease_expires_at: { type: 'string' },
      heartbeat_at: { type: 'string' },
    },
    required: ['execution_id', 'status', 'lease_expires_at', 'heartbeat_at'],
  },

  ops_terminal: {
    type: 'object',
    properties: {
      execution_id: { type: 'string' },
      task_id: { type: 'string' },
      task_version: { type: 'number' },
      outcome: { type: 'string' },
      task_status: { type: 'string' },
      execution_status: { type: 'string' },
    },
    required: [
      'execution_id',
      'task_id',
      'task_version',
      'outcome',
      'task_status',
      'execution_status',
    ],
  },

  ops_ack: {
    type: 'object',
    properties: {
      execution_id: { type: 'string' },
      receipt: { type: 'string' },
      acked: { type: 'boolean' },
    },
    required: ['execution_id', 'receipt', 'acked'],
  },

  ops_nack: {
    type: 'object',
    properties: {
      execution_id: { type: 'string' },
      receipt: { type: 'string' },
      nacked: { type: 'boolean' },
      requeued: { type: 'boolean' },
    },
    required: ['execution_id', 'receipt', 'nacked', 'requeued'],
  },

  search_docs: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      total: { type: 'number' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            chunk_id: { type: 'string' },
            document_id: { type: 'string' },
            filename: { type: 'string' },
            title: { type: 'string' },
            section: { type: 'string' },
            snippet: { type: 'string' },
            score: { type: 'number' },
            source: { type: 'string' },
          },
          required: [
            'chunk_id',
            'document_id',
            'filename',
            'title',
            'section',
            'snippet',
            'score',
            'source',
          ],
        },
      },
    },
    required: ['success', 'total', 'items'],
  },

  get_doc: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      document: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          filename: { type: 'string' },
          title: { type: 'string' },
          description: { type: ['string', 'null'] },
          doc_type: { type: ['string', 'null'] },
          tags: { type: 'array', items: { type: 'string' } },
          size_bytes: { type: 'number' },
          checksum: { type: 'string' },
        },
        required: ['id', 'filename', 'title', 'description', 'doc_type', 'tags', 'size_bytes', 'checksum'],
      },
      chunks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            chunk_id: { type: 'string' },
            chunk_index: { type: 'number' },
            section: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['chunk_id', 'chunk_index', 'section', 'content'],
        },
      },
      total_chunks: { type: 'number' },
      truncated: { type: 'boolean' },
      next_cursor: { type: ['string', 'null'] },
    },
    required: ['success', 'document', 'chunks', 'total_chunks', 'truncated', 'next_cursor'],
  },

  query_board_analytics: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      workspace_id: { type: 'string' },
      generated_at: { type: 'string' },
      timezone: { type: 'string' },
      data_as_of: { type: 'string' },
      period: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
          label: { type: 'string' },
          sprint_id: { type: ['string', 'null'] },
        },
        required: ['type', 'from', 'to', 'label', 'sprint_id'],
      },
      comparison_period: { type: ['object', 'null'] },
      metrics: { type: 'object' },
      comparison: { type: ['object', 'null'] },
      groups: { type: ['object', 'null'] },
      warnings: { type: 'array', items: { type: 'string' } },
      definitions: { type: 'object' },
    },
    required: [
      'success',
      'workspace_id',
      'generated_at',
      'timezone',
      'data_as_of',
      'period',
      'comparison_period',
      'metrics',
      'comparison',
      'groups',
      'warnings',
      'definitions',
    ],
  },
  create_report: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      title: { type: 'string' },
      format: { type: 'string' },
      delivered_format: { type: 'string' },
      markdown: { type: 'string' },
      summary: { type: 'object' },
      file: { type: ['object', 'null'] },
      saved_report: { type: 'object' },
    },
    required: ['success', 'title', 'format', 'delivered_format', 'markdown', 'summary', 'file'],
  },
  save_report: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      report: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          visibility: { type: 'string' },
          version: { type: 'number' },
          created_by: { type: ['string', 'null'] },
          created_at: { type: ['string', 'null'] },
          updated_at: { type: ['string', 'null'] },
          updated: { type: 'boolean' },
        },
        required: ['id', 'name', 'description', 'visibility', 'version', 'created_by', 'created_at', 'updated_at', 'updated'],
      },
    },
    required: ['success', 'report'],
  },
  list_reports: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      builtin_templates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['id', 'name', 'description'],
        },
      },
      reports: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: ['string', 'null'] },
            visibility: { type: 'string' },
            version: { type: 'number' },
            created_by: { type: ['string', 'null'] },
            updated_at: { type: ['string', 'null'] },
          },
          required: ['id', 'name', 'description', 'visibility', 'version', 'created_by', 'updated_at'],
        },
      },
    },
    required: ['success', 'builtin_templates', 'reports'],
  },
  schedule_report: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      schedule: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          workspace_id: { type: 'string' },
          report_id: { type: 'string' },
          chat_id: { type: 'number' },
          message_thread_id: { type: ['number', 'null'] },
          format: { type: 'string' },
          frequency: { type: 'string' },
          day_of_week: { type: ['number', 'null'] },
          day_of_month: { type: ['number', 'null'] },
          time_of_day: { type: 'string' },
          timezone: { type: 'string' },
          enabled: { type: 'boolean' },
          next_run_at: { type: ['string', 'null'] },
          last_run_at: { type: ['string', 'null'] },
          last_status: { type: ['string', 'null'] },
          last_error: { type: ['string', 'null'] },
          attempts: { type: 'number' },
          created_by: { type: ['string', 'null'] },
          created_at: { type: ['string', 'null'] },
          updated_at: { type: ['string', 'null'] },
        },
        required: ['id', 'workspace_id', 'report_id', 'chat_id', 'message_thread_id', 'format', 'frequency', 'day_of_week', 'day_of_month', 'time_of_day', 'timezone', 'enabled', 'next_run_at', 'last_run_at', 'last_status', 'last_error', 'attempts', 'created_by', 'created_at', 'updated_at'],
      },
    },
    required: ['success', 'schedule'],
  },
  list_report_schedules: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      schedules: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            report_id: { type: 'string' },
            report_name: { type: ['string', 'null'] },
            chat_id: { type: 'number' },
            format: { type: 'string' },
            frequency: { type: 'string' },
            time_of_day: { type: 'string' },
            timezone: { type: 'string' },
            enabled: { type: 'boolean' },
            next_run_at: { type: ['string', 'null'] },
            last_status: { type: ['string', 'null'] },
            last_error: { type: ['string', 'null'] },
          },
          required: ['id', 'report_id', 'report_name', 'chat_id', 'format', 'frequency', 'time_of_day', 'timezone', 'enabled', 'next_run_at', 'last_status', 'last_error'],
        },
      },
    },
    required: ['success', 'schedules'],
  },
  cancel_report_schedule: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      schedule_id: { type: 'string' },
      enabled: { type: 'boolean' },
    },
    required: ['success', 'schedule_id', 'enabled'],
  },
  get_task_relations: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      task: { type: 'object' },
      blocked_by: { type: 'array', items: { type: 'object' } },
      blocks: { type: 'array', items: { type: 'object' } },
      graph: { type: ['object', 'null'] },
      critical_path: { type: ['array', 'null'], items: { type: 'object' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['success', 'task', 'blocked_by', 'blocks', 'graph', 'critical_path', 'warnings'],
  },
  search_workspace: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      items: { type: 'array', items: { type: 'object' } },
      counts_by_entity: { type: 'object' },
      truncated: { type: 'boolean' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['success', 'items', 'counts_by_entity', 'truncated', 'warnings'],
  },
  read_task_attachment: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      filename: { type: 'string' },
      mime_type: { type: 'string' },
      size_bytes: { type: 'number' },
      extraction: { type: 'string' },
      text: { type: 'string' },
      truncated: { type: 'boolean' },
      sheets: { type: 'array', items: { type: 'object' } },
      warnings: { type: 'array', items: { type: 'string' } },
      notice: { type: 'string' },
    },
    required: ['success', 'filename', 'mime_type', 'size_bytes', 'extraction', 'text', 'truncated', 'warnings', 'notice'],
  },
  get_sprints: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      sprints: { type: 'array', items: { type: 'object' } },
      total: { type: 'number' },
    },
    required: ['success', 'sprints', 'total'],
  },
  get_active_sprint: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      sprint: { type: ['object', 'null'] },
      message: { type: ['string', 'null'] },
    },
    required: ['success', 'sprint', 'message'],
  },
  get_sprint_report: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      sprint: { type: 'object' },
      period: { type: 'object' },
      metrics: { type: 'object' },
      warnings: { type: 'array', items: { type: 'string' } },
      generated_at: { type: 'string' },
    },
    required: ['success', 'sprint', 'period', 'metrics', 'warnings', 'generated_at'],
  },
  suggest_sprint_scope: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      sprint: { type: 'object' },
      selected: { type: 'array', items: { type: 'object' } },
      excluded: { type: 'array', items: { type: 'object' } },
      totals: { type: 'object' },
      formula: { type: 'string' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['success', 'sprint', 'selected', 'excluded', 'totals', 'formula', 'warnings'],
  },
  list_calendar_events: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      timezone: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      total: { type: 'number' },
      truncated: { type: 'boolean' },
      events: { type: 'array', items: { type: 'object' } },
    },
    required: ['success', 'timezone', 'from', 'to', 'total', 'truncated', 'events'],
  },
  get_calendar_connection_status: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      connections: { type: 'array', items: { type: 'object' } },
      local_events_supported: { type: 'boolean' },
      external_events_read_only: { type: 'boolean' },
    },
    required: ['success', 'connections', 'local_events_supported', 'external_events_read_only'],
  },
  create_calendar_event: {
    type: 'object',
    properties: { success: { type: 'boolean' }, event: { type: 'object' } },
    required: ['success', 'event'],
  },
  update_calendar_event: {
    type: 'object',
    properties: { success: { type: 'boolean' }, event: { type: 'object' } },
    required: ['success', 'event'],
  },
  delete_calendar_event: {
    type: 'object',
    properties: { success: { type: 'boolean' }, event_id: { type: 'string' }, deleted: { type: 'boolean' } },
    required: ['success', 'event_id', 'deleted'],
  },
  update_calendar_reminder: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      event_id: { type: 'string' },
      reminder_minutes_before: { type: ['number', 'null'] },
    },
    required: ['success', 'event_id', 'reminder_minutes_before'],
  },
  list_task_templates: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      templates: { type: 'array', items: { type: 'object' } },
      total: { type: 'number' },
    },
    required: ['success', 'templates', 'total'],
  },
  create_task_template: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      template: { type: 'object' },
      updated: { type: 'boolean' },
    },
    required: ['success', 'template', 'updated'],
  },
  apply_task_template: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      template_id: { type: 'string' },
      task: { type: 'object' },
      subtasks: { type: 'array', items: { type: 'object' } },
    },
    required: ['success', 'template_id', 'task', 'subtasks'],
  },
  list_recurring_tasks: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      recurring_tasks: { type: 'array', items: { type: 'object' } },
    },
    required: ['success', 'recurring_tasks'],
  },
  create_recurring_task: {
    type: 'object',
    properties: { success: { type: 'boolean' }, recurring: { type: 'object' } },
    required: ['success', 'recurring'],
  },
  cancel_recurring_task: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      recurring_id: { type: 'string' },
      enabled: { type: 'boolean' },
    },
    required: ['success', 'recurring_id', 'enabled'],
  },
  attach_task_file: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      attachment: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          task_id: { type: 'string' },
          filename: { type: 'string' },
          mime_type: { type: 'string' },
          size_bytes: { type: 'number' },
          source: { type: 'string' },
          author_type: { type: 'string' },
          created_at: { type: 'string' },
        },
        required: ['id', 'task_id', 'filename', 'mime_type', 'size_bytes', 'source', 'author_type', 'created_at'],
      },
    },
    required: ['success', 'attachment'],
  },

  update_doc_section: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      document_id: { type: 'string' },
      heading: { type: 'string' },
      mode: { type: 'string' },
      changed: { type: 'boolean' },
      chars_added: { type: 'number' },
      doc_bytes: { type: 'number' },
      section_chars: { type: 'number' },
      checksum: { type: 'string' },
      status: { type: 'string' },
      created_document: { type: 'boolean' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: [
      'success',
      'document_id',
      'heading',
      'mode',
      'changed',
      'chars_added',
      'doc_bytes',
      'section_chars',
      'checksum',
      'status',
      'created_document',
      'warnings',
    ],
  },

  create_tasks: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      results: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            index: { type: 'number' },
            temp_key: { type: ['string', 'null'] },
            success: { type: 'boolean' },
            task: {
              type: 'object',
              properties: {
                task_id: { type: 'string' },
                task_number: { type: 'number' },
                full_id: { type: 'string' },
                title: { type: 'string' },
                column: { type: 'string' },
                created_at: { type: 'string' },
                version: { type: 'number' },
                relation_created: { type: 'boolean' },
              },
              required: [
                'task_id',
                'task_number',
                'full_id',
                'title',
                'column',
                'created_at',
                'version',
              ],
            },
            error: BATCH_ERROR_SCHEMA,
          },
          required: ['index', 'success'],
        },
      },
      created_count: { type: 'number' },
      failed_count: { type: 'number' },
    },
    required: ['success', 'results', 'created_count', 'failed_count'],
  },

  update_tasks: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      results: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            index: { type: 'number' },
            success: { type: 'boolean' },
            task_id: { type: ['string', 'null'] },
            version: { type: 'number' },
            updated_fields: { type: 'array', items: { type: 'string' } },
            updated_at: { type: 'string' },
            task: TASK_SNAPSHOT_SCHEMA,
            error: BATCH_ERROR_SCHEMA,
          },
          required: ['index', 'success'],
        },
      },
      updated_count: { type: 'number' },
      failed_count: { type: 'number' },
    },
    required: ['success', 'results', 'updated_count', 'failed_count'],
  },

  undo: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      restored: { type: 'boolean' },
    },
    required: ['success', 'restored'],
  },
};

const DRY_RUN_PREVIEW_SCHEMA: McpJsonSchema = {
  type: 'object',
  properties: {
    action: { type: 'string' },
  },
  required: ['action'],
};

/**
 * Мутирующий инструмент с dry_run возвращает либо обычный результат, либо
 * конверт { success: true, dry_run: true, preview }. anyOf описывает оба
 * варианта и сохраняет обязательные поля обычного ответа.
 */
function withDryRun(schema: McpJsonSchema): McpJsonSchema {
  return {
    type: 'object',
    properties: {
      ...(schema.properties ?? {}),
      dry_run: { type: 'boolean' },
      preview: DRY_RUN_PREVIEW_SCHEMA,
    },
    required: ['success'],
    anyOf: [
      schema,
      {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          dry_run: { type: 'boolean' },
          preview: DRY_RUN_PREVIEW_SCHEMA,
        },
        required: ['success', 'dry_run', 'preview'],
      },
    ],
  };
}

export const TOOL_OUTPUT_SCHEMAS: Record<string, McpJsonSchema> = Object.fromEntries(
  Object.entries(BASE_TOOL_OUTPUT_SCHEMAS).map(([name, schema]) => [
    name,
    DRY_RUN_SUPPORTED_TOOLS.has(name) ? withDryRun(schema) : schema,
  ]),
);
