/**
 * Аннотации и схемы ответов инструментов MCP (спецификация MCP, 2025-03-26).
 *
 * · `annotations` (readOnlyHint / destructiveHint / idempotentHint) — клиент
 *   решает, спрашивать ли подтверждение у человека и можно ли повторять вызов;
 * · `outputSchema` — машинно-проверяемая форма ответа: вместе с
 *   `structuredContent` клиент может разобрать результат без угадывания.
 *
 * Схемы описывают ЯДРО ответа (обязательные поля), а не весь набор: лишние
 * поля в structuredContent допустимы, поэтому схема не ломается, когда домен
 * добавляет новые поля. Если у инструмента схемы нет — форма ответа не
 * объявлена (outputSchema в MCP необязателен).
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
  type: string;
  description?: string;
  properties?: Record<string, unknown>;
  items?: unknown;
  required?: string[];
  enum?: unknown[];
  additionalProperties?: boolean;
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

  create_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  update_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  move_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  escalate_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  handoff_task: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  add_relation: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  remove_relation: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  add_comment: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  send_message_to_chat: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },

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
 * Схемы ответов. Объявлены там, где форма стабильна и проверяема:
 * список задач, счётчик квоты, простые мутации с фиксированным набором полей.
 * У сложных ответов (get_task_context, ops_*) схемы нет — форма не объявлена.
 */
export const TOOL_OUTPUT_SCHEMAS: Record<string, McpJsonSchema> = {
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
    },
    required: ['success', 'subtasks'],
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

  undo: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      restored: { type: 'boolean' },
    },
    required: ['success', 'restored'],
  },
};
