// src/lib/server/assistant/tools.ts
// Инструменты ассистента: KB, доска (read + write по режиму доступа), веб и файлы.
// Allowlist строится на сервере из политики/флагов; модель не может расширить набор.

import { lookup } from 'node:dns/promises';
import { searchDocs } from '../../../../lib/domain/agent/searchDocs';
import { getDoc } from '../../../../lib/domain/agent/getDoc';
import { findTasks } from '../../../../lib/domain/agent/findTasks';
import { getTaskContext } from '../../../../lib/domain/agent/getTaskContext';
import { createServerClient } from '../../../../lib/supabase';
import { createNodePinnedFetch } from '../pinnedWebFetch';
import type { AgentRequestContext } from '../../../../lib/shared/mcpAuth';
import {
  createWebFetchTool,
  createWebSearchTool,
} from '../../../../supabase/functions/agent-runtime/webTools';
import {
  ASSISTANT_DEFAULTS,
  getAssistantToolAllowlist,
  truncateAssistantText,
  type AssistantAccessMode,
  type AssistantPolicy,
  type AssistantRole,
  type AssistantToolName,
} from './policy';
import {
  commentAssistantTask,
  createAssistantTask,
  requestAssistantTaskDeletion,
  updateAssistantTask,
} from './actions';
import type { ProviderToolDef } from './providerTypes';
import { resolveAssistantTaskPeriod } from './period';
import {
  ASSISTANT_FILE_TOOL_DEFINITIONS,
  generateAssistantFile,
  isAssistantFileTool,
  type GeneratedAssistantFile,
} from './files';

export interface AssistantToolContext {
  workspaceId: string;
  agentName: string;
  role: AssistantRole;
  policy: AssistantPolicy;
  accessMode?: AssistantAccessMode;
  webEnabled: boolean;
  filesEnabled: boolean;
  deadlineAt: number;
  workerId?: string | null;
  questionId?: string | null;
  chatId?: number | null;
  threadId?: string | null;
  messageThreadId?: number | null;
  telegramUserId?: number | null;
}

export interface AssistantPendingDeletionInfo {
  id: string;
  taskId: string;
  fullId: string | null;
  title: string;
}

export interface AssistantToolRegistry {
  definitions: ProviderToolDef[];
  generatedFiles: GeneratedAssistantFile[];
  pendingDeletion: AssistantPendingDeletionInfo | null;
  execute(name: string, args: Record<string, unknown>): Promise<string>;
}

function makeAgentContext(ctx: AssistantToolContext): AgentRequestContext {
  return {
    workspaceId: ctx.workspaceId,
    allowedTools: 'all',
    canSendMessages: false,
    maxTasksPerMinute: 0,
    keyHash: 'assistant',
    keyAgentName: ctx.agentName,
    keyOwnerWorkerId: null,
    keyOwnerRole: ctx.role,
    agentName: ctx.agentName,
  };
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function asString(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function errorJson(error: string, message: string, extra?: Record<string, unknown>): string {
  return JSON.stringify({ ok: false, error, message, ...(extra ?? {}) });
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + stableStringify(record[key]))
      .join(',') +
    '}'
  );
}

const VALID_COLUMNS = ['backlog', 'in_progress', 'review', 'done'] as const;
const TASK_LIST_FIELDS = ['description', 'priority', 'deadline', 'tags', 'needs_human'];

function slimTask(task: any): Record<string, unknown> {
  return {
    id: task.id,
    full_id: task.full_id,
    title: task.title,
    column: task.column,
    priority: task.priority ?? null,
    deadline: task.deadline ?? null,
    tags: Array.isArray(task.tags) ? task.tags : undefined,
    needs_human: task.needs_human ?? undefined,
    is_blocked: task.is_blocked,
    assigned_to: task.assigned_to ?? null,
    version: task.version ?? null,
    description: typeof task.description === 'string' ? truncateAssistantText(task.description, 2500) : null,
  };
}

interface AssistantBoardTaskRow {
  id: string;
  task_number: number | null;
  title: string;
  priority: string | null;
  deadline: string | null;
  tags: string[] | null;
  needs_human: boolean | null;
  is_blocked: boolean | null;
  moved_to_column_at: string | null;
  updated_at: string | null;
  version: number | null;
}

async function listAssistantTasks(params: {
  workspaceId: string;
  column: string;
  limit: number;
  since: string | null;
  until: string | null;
}): Promise<{
  tasks: Array<Record<string, unknown>>;
  total: number;
  truncated: boolean;
}> {
  const supabase = createServerClient() as any;
  const { data: workspace, error: wsError } = await supabase
    .from('workspaces')
    .select('task_prefix')
    .eq('id', params.workspaceId)
    .maybeSingle();
  if (wsError) throw new Error('Не удалось определить префикс доски.');
  const prefix = typeof workspace?.task_prefix === 'string' ? workspace.task_prefix : '';

  const dateField = params.column === 'done' ? 'moved_to_column_at' : 'updated_at';
  let query = supabase
    .from('tasks')
    .select(
      'id, task_number, title, priority, deadline, tags, needs_human, is_blocked, moved_to_column_at, updated_at, version',
      { count: 'exact' },
    )
    .eq('workspace_id', params.workspaceId)
    .is('parent_task_id', null)
    .eq('column', params.column);
  if (params.since) query = query.gte(dateField, params.since);
  if (params.until) query = query.lte(dateField, params.until);
  query = query.order(dateField, { ascending: false, nullsFirst: false }).limit(params.limit);

  const { data, error, count } = await query;
  if (error) throw new Error('Не удалось получить список задач.');
  const rows = (data ?? []) as AssistantBoardTaskRow[];
  const total = typeof count === 'number' ? count : rows.length;
  const tasks = rows.map((row) => ({
    id: row.id,
    full_id: row.task_number != null && prefix ? prefix + '-' + row.task_number : null,
    title: row.title,
    column: params.column,
    priority: row.priority ?? null,
    deadline: row.deadline ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    needs_human: row.needs_human === true,
    is_blocked: row.is_blocked === true,
    completed_at: params.column === 'done' ? row.moved_to_column_at ?? null : undefined,
    updated_at: row.updated_at ?? null,
    version: row.version ?? null,
  }));
  return { tasks, total, truncated: rows.length < total };
}

function docToolDefinitions(): Record<'search_docs' | 'get_doc', ProviderToolDef> {
  return {
    search_docs: {
      name: 'search_docs',
      description:
        'Поиск по базе знаний доски (локальный полнотекстовый поиск по чанкам). Возвращает документы и фрагменты с section/snippet. Используй первым для вопросов про процессы, документацию и договорённости.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200, description: 'Поисковый запрос' },
          limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Сколько фрагментов (по умолчанию 5)' },
          document_id: { type: 'string', description: 'Опционально: UUID документа' },
        },
      },
    },
    get_doc: {
      name: 'get_doc',
      description:
        'Прочитать документ базы знаний по document_id (чанками, с курсором). Возвращает заголовок, раздел и текст фрагментов.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['document_id'],
        properties: {
          document_id: { type: 'string', minLength: 1, description: 'UUID документа' },
          cursor: { type: 'string', description: 'Курсор следующей страницы (необязательно)' },
          limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Сколько чанков (по умолчанию 4)' },
        },
      },
    },
  };
}

function boardToolDefinitions(): Record<
  'find_tasks' | 'get_tasks_by_column' | 'get_task_context',
  ProviderToolDef
> {
  return {
    find_tasks: {
      name: 'find_tasks',
      description:
        'Найти задачи доски по full_id (например ONIT-42), номеру, UUID или подстроке названия. Возвращает список задач с описанием, колонкой, приоритетом, дедлайном и тегами.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200, description: 'Поисковый запрос' },
          column: { type: 'string', enum: [...VALID_COLUMNS], description: 'Фильтр по колонке' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Максимум задач (по умолчанию 8)' },
        },
      },
    },
    get_tasks_by_column: {
      name: 'get_tasks_by_column',
      description:
        'Список задач в колонке доски (backlog/in_progress/review/done) с full_id, названием, приоритетом, дедлайном, тегами и временем перемещения в колонку. Для вопросов «сделано за эту неделю/сегодня» вызывай ОДИН раз: column="done", period="this_week" (или since/until ISO) — фильтр по времени попадания в done (moved_to_column_at). Для остальных колонок период фильтруется по updated_at. Возвращает total и truncated.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['column'],
        properties: {
          column: { type: 'string', enum: [...VALID_COLUMNS] },
          period: {
            type: 'string',
            enum: ['today', 'this_week', 'last_7_days'],
            description: 'Готовый период (МСК): today — с 00:00 сегодня; this_week — с понедельника 00:00; last_7_days — последние 7 суток',
          },
          since: { type: 'string', description: 'ISO-дата/время начала периода (включительно), если period не задан' },
          until: { type: 'string', description: 'ISO-дата/время конца периода (включительно), если period не задан' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Максимум задач (по умолчанию 50, до 100)' },
        },
      },
    },
    get_task_context: {
      name: 'get_task_context',
      description:
        'Получить контекст задачи по UUID: описание, историю колонок, связи. Используй после find_tasks, когда нужен подробный разбор задачи.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id'],
        properties: {
          task_id: { type: 'string', minLength: 1, description: 'UUID задачи' },
        },
      },
    },
  };
}

function writeToolDefinitions(): Record<
  'create_task' | 'update_task' | 'add_comment' | 'delete_task',
  ProviderToolDef
> {
  const nullableDate = {
    anyOf: [{ type: 'string' }, { type: 'null' }],
  };
  return {
    create_task: {
      name: 'create_task',
      description:
        'Создать новую задачу в доске от имени спросившего (в пределах его прав). Возвращает id, full_id и version. Используй только по явной просьбе пользователя; после успеха сообщи full_id.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['title'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          description: { type: 'string', maxLength: 20000 },
          column: { type: 'string', enum: ['backlog', 'in_progress', 'review'], description: 'Колонка (по умолчанию backlog)' },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          deadline: { ...nullableDate, description: 'ISO-дата или null' },
          tags: { type: 'array', maxItems: 50, items: { type: 'string' } },
          complexity: { type: 'integer', enum: [1, 2, 3] },
        },
      },
    },
    update_task: {
      name: 'update_task',
      description:
        'Изменить поля существующей задачи (title, description, priority, deadline, tags, complexity) от имени спросившего, в пределах его прав. Обязательно передай version из get_task_context или списка задач; при version_conflict перечитай задачу. Нельзя менять колонку, metadata, needs_human и эскалации.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id', 'version'],
        properties: {
          task_id: { type: 'string', minLength: 1 },
          version: { type: 'integer', minimum: 0 },
          title: { type: 'string', minLength: 1, maxLength: 500 },
          description: { type: 'string', maxLength: 20000 },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          deadline: { ...nullableDate, description: 'ISO-дата или null' },
          tags: { type: 'array', maxItems: 50, items: { type: 'string' } },
          complexity: { type: 'integer', enum: [1, 2, 3] },
        },
      },
    },
    add_comment: {
      name: 'add_comment',
      description:
        'Добавить комментарий к задаче от имени спросившего (в пределах его прав). Возвращает comment_id и task_full_id.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id', 'body'],
        properties: {
          task_id: { type: 'string', minLength: 1 },
          body: { type: 'string', minLength: 1, maxLength: 2000 },
        },
      },
    },
    delete_task: {
      name: 'delete_task',
      description:
        'Запросить удаление задачи. НЕ удаляет сразу: создаёт запрос на подтверждение, пользователь должен ответить «подтверждаю» (или «отмена»). Требует актуальную version и право удаления у спросившего. После вызова попроси пользователя подтвердить удаление.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id', 'version'],
        properties: {
          task_id: { type: 'string', minLength: 1 },
          version: { type: 'integer', minimum: 0 },
        },
      },
    },
  };
}

async function resolveNodeHosts(hostname: string): Promise<string[]> {
  const hosts = await lookup(hostname, { all: true });
  return hosts.map((entry) => entry.address);
}

function safeWebResult(result: any): unknown {
  if (!result || result.ok !== true) {
    return {
      ok: false,
      error: result?.error ?? 'web_failed',
      message: result?.message ?? 'Веб-запрос не удался.',
    };
  }
  if (Array.isArray(result.results)) {
    return {
      ok: true,
      provider: result.provider ?? null,
      query: result.query ?? null,
      results: result.results.map((r: any) => ({
        title: r.title,
        url: r.url,
        snippet: typeof r.snippet === 'string' ? r.snippet.slice(0, 600) : '',
      })),
    };
  }
  return {
    ok: true,
    url: result.url,
    status: result.status,
    content_type: result.content_type,
    title: result.title,
    text: typeof result.text === 'string' ? result.text : '',
    truncated: result.truncated,
  };
}

export function createAssistantToolRegistry(ctx: AssistantToolContext): AssistantToolRegistry {
  const allowlist = getAssistantToolAllowlist({
    policy: ctx.policy,
    webEnabled: ctx.webEnabled,
    filesEnabled: ctx.filesEnabled,
    accessMode: ctx.accessMode ?? 'read_only',
  });
  const allowed = new Set<string>(allowlist);
  const definitions: ProviderToolDef[] = [];
  const generatedFiles: GeneratedAssistantFile[] = [];
  const resultCache = new Map<string, string>();
  let pendingDeletion: AssistantPendingDeletionInfo | null = null;
  let webSearchCalls = 0;
  let webFetchCalls = 0;
  let writeCallsUsed = 0;

  const docDefs = docToolDefinitions();
  const boardDefs = boardToolDefinitions();
  const writeDefs = writeToolDefinitions();
  const WRITE_TOOL_NAMES = new Set(['create_task', 'update_task', 'add_comment', 'delete_task']);
  const webOptions = {
    tavilyApiKey: process.env.TAVILY_API_KEY,
    resolveHosts: resolveNodeHosts,
    fetchPinnedImpl: createNodePinnedFetch(),
  };
  const webTools = {
    web_search: createWebSearchTool(webOptions),
    web_fetch: createWebFetchTool(webOptions),
  };

  for (const name of allowlist) {
    if (name === 'search_docs' || name === 'get_doc') {
      definitions.push(docDefs[name]);
    } else if (name === 'find_tasks' || name === 'get_tasks_by_column' || name === 'get_task_context') {
      definitions.push(boardDefs[name]);
    } else if (name === 'create_task' || name === 'update_task' || name === 'add_comment' || name === 'delete_task') {
      definitions.push(writeDefs[name]);
    } else if (name === 'web_search' || name === 'web_fetch') {
      const tool = webTools[name];
      definitions.push({ name: tool.name, description: tool.description, parameters: tool.parameters });
    } else if (isAssistantFileTool(name)) {
      definitions.push(ASSISTANT_FILE_TOOL_DEFINITIONS[name]);
    }
  }

  async function executeDataTool(name: AssistantToolName, args: Record<string, unknown>): Promise<unknown> {
    const key = makeAgentContext(ctx);
    const agentName = ctx.agentName;

    if (name === 'search_docs') {
      const query = asString(args.query);
      if (!query) return { ok: false, error: 'invalid_arguments', message: 'query обязателен.' };
      const limit = clampInt(args.limit, 5, 1, 10);
      const documentId = asString(args.document_id) || undefined;
      const res = await searchDocs({ key, agentName, query: query.slice(0, 200), limit, document_id: documentId });
      return {
        ok: true,
        total: res.total,
        items: res.items.map((item: any) => ({
          document_id: item.document_id,
          title: item.title,
          filename: item.filename,
          section: item.section,
          snippet: typeof item.snippet === 'string' ? truncateAssistantText(item.snippet, 1200) : '',
          score: item.score,
        })),
      };
    }

    if (name === 'get_doc') {
      const documentId = asString(args.document_id);
      if (!documentId) return { ok: false, error: 'invalid_arguments', message: 'document_id обязателен.' };
      const cursor = asString(args.cursor) || undefined;
      const limit = clampInt(args.limit, 4, 1, 10);
      const res = await getDoc({ key, agentName, document_id: documentId, cursor, limit });
      return {
        ok: true,
        document: {
          id: res.document.id,
          title: res.document.title,
          filename: res.document.filename,
          description: res.document.description,
          tags: res.document.tags,
        },
        chunks: res.chunks.map((chunk: any) => ({
          section: chunk.section,
          content: truncateAssistantText(chunk.content ?? '', 3000),
        })),
        total_chunks: res.total_chunks,
        truncated: res.truncated,
        next_cursor: res.next_cursor,
      };
    }

    if (name === 'find_tasks') {
      const query = asString(args.query);
      if (!query) return { ok: false, error: 'invalid_arguments', message: 'query обязателен.' };
      const column = asString(args.column);
      if (column && !(VALID_COLUMNS as readonly string[]).includes(column)) {
        return { ok: false, error: 'invalid_arguments', message: 'Недопустимая колонка.' };
      }
      const limit = clampInt(args.limit, 8, 1, 20);
      const res: any = await findTasks({
        key,
        agentName,
        query: query.slice(0, 200),
        column: (column || undefined) as any,
        limit,
        fields: TASK_LIST_FIELDS,
      });
      return {
        ok: true,
        total: res.total ?? res.tasks?.length ?? 0,
        truncated: res.truncated === true,
        next_cursor: res.next_cursor ?? null,
        tasks: (res.tasks ?? []).map(slimTask),
      };
    }

    if (name === 'get_tasks_by_column') {
      const column = asString(args.column);
      if (!(VALID_COLUMNS as readonly string[]).includes(column)) {
        return { ok: false, error: 'invalid_arguments', message: 'column обязателен: backlog|in_progress|review|done.' };
      }
      const limit = clampInt(args.limit, 50, 1, 100);
      const periodResult = resolveAssistantTaskPeriod({
        period: args.period,
        since: args.since,
        until: args.until,
      });
      if (!periodResult.ok) {
        return { ok: false, error: 'invalid_arguments', message: periodResult.message };
      }
      const bounds = periodResult.bounds;
      const listed = await listAssistantTasks({
        workspaceId: ctx.workspaceId,
        column,
        limit,
        since: bounds.since,
        until: bounds.until,
      });
      return {
        ok: true,
        column,
        period: bounds.period,
        since: bounds.since,
        until: bounds.until,
        total: listed.total,
        truncated: listed.truncated,
        tasks: listed.tasks,
      };
    }

    if (name === 'get_task_context') {
      const taskId = asString(args.task_id);
      if (!taskId) return { ok: false, error: 'invalid_arguments', message: 'task_id обязателен.' };
      const res: any = await getTaskContext({
        key,
        agentName,
        task_id: taskId,
        include_workspace_context: false,
        include_memory_summary: false,
        include_attachments: false,
        include_docs: false,
        events_limit: 0,
      });
      const task = res.task ?? {};
      return {
        ok: true,
        task: {
          id: task.id,
          full_id: task.full_id,
          title: task.title,
          description: typeof task.description === 'string' ? truncateAssistantText(task.description, 4000) : null,
          column: task.column,
          priority: task.priority ?? null,
          deadline: task.deadline ?? null,
          is_blocked: task.is_blocked,
          needs_human: task.needs_human,
          escalation_reason: task.escalation_reason ?? null,
          moved_to_column_at: task.moved_to_column_at ?? null,
          version: typeof task.version === 'number' ? task.version : null,
        },
        column_history: Array.isArray(res.column_history) ? res.column_history.slice(-10) : [],
        subgraph: res.subgraph ?? null,
      };
    }

    return { ok: false, error: 'unknown_tool', message: 'Инструмент недоступен.' };
  }

  async function execute(name: string, args: Record<string, unknown>): Promise<string> {
    if (!allowed.has(name)) {
      return errorJson('tool_not_allowed', 'Инструмент запрещён для ассистента.');
    }

    // Дедуп: повторный вызов с теми же аргументами не тратит внешний запрос/токены.
    const cacheKey = name + ':' + stableStringify(args);
    const cached = resultCache.get(cacheKey);
    if (cached !== undefined) return cached;

    if (name === 'web_search' && webSearchCalls >= ASSISTANT_DEFAULTS.maxWebSearchCalls) {
      return errorJson(
        'web_limit',
        'Лимит web_search на один вопрос исчерпан (' +
          ASSISTANT_DEFAULTS.maxWebSearchCalls +
          '). Используй уже полученные результаты.',
      );
    }
    if (name === 'web_fetch' && webFetchCalls >= ASSISTANT_DEFAULTS.maxWebFetchCalls) {
      return errorJson(
        'web_limit',
        'Лимит web_fetch на один вопрос исчерпан (' +
          ASSISTANT_DEFAULTS.maxWebFetchCalls +
          '). Используй уже полученные результаты.',
      );
    }
    if (WRITE_TOOL_NAMES.has(name)) {
      if (!ctx.workerId) {
        return errorJson('forbidden', 'Не удалось определить участника доски для изменения.');
      }
      if (writeCallsUsed >= ASSISTANT_DEFAULTS.maxWriteCalls) {
        return errorJson(
          'write_limit',
          'Лимит изменяющих действий на один вопрос исчерпан (' +
            ASSISTANT_DEFAULTS.maxWriteCalls +
            ').',
        );
      }
      writeCallsUsed += 1;
    }

    try {
      let output: string;
      if (name === 'web_search' || name === 'web_fetch') {
        const tool = webTools[name];
        if (!tool.execute) return errorJson('tool_failed', 'Инструмент недоступен.');
        if (name === 'web_search') webSearchCalls += 1;
        else webFetchCalls += 1;
        const toolCtx = {
          supabase: null,
          workspaceId: ctx.workspaceId,
          taskId: '',
          executionId: '',
          runId: '',
          agentName: ctx.agentName,
          baseUrl: '',
          apiKey: '',
          deadlineAt: ctx.deadlineAt,
        };
        const result = await tool.execute(toolCtx as never, args);
        output = JSON.stringify(safeWebResult(result));
      } else if (isAssistantFileTool(name)) {
        if (generatedFiles.length >= ASSISTANT_DEFAULTS.maxFiles) {
          return errorJson(
            'file_limit',
            'Можно создать не больше ' + ASSISTANT_DEFAULTS.maxFiles + ' файлов за один вопрос.',
          );
        }
        const result = await generateAssistantFile(name, args);
        if (!result.ok) {
          output = errorJson(result.error, result.message);
        } else {
          generatedFiles.push(result.file);
          output = JSON.stringify({
            ok: true,
            filename: result.file.filename,
            mime_type: result.file.mimeType,
            note: 'Файл создан и будет отправлен в чат вместе с ответом. Не вызывай create_* повторно для того же файла.',
          });
        }
      } else if (name === 'create_task') {
        const result = await createAssistantTask({
          workspaceId: ctx.workspaceId,
          workerId: ctx.workerId ?? null,
          questionId: ctx.questionId ?? null,
          agentName: ctx.agentName,
          input: args,
        });
        output = JSON.stringify(result);
      } else if (name === 'update_task') {
        const taskId = asString(args.task_id);
        const version = typeof args.version === 'number' ? args.version : NaN;
        if (!taskId || !Number.isInteger(version)) {
          output = errorJson('invalid_arguments', 'task_id и version обязательны.');
        } else {
          const fields: Record<string, unknown> = { ...args };
          delete fields.task_id;
          delete fields.version;
          const result = await updateAssistantTask({
            workspaceId: ctx.workspaceId,
            workerId: ctx.workerId ?? null,
            questionId: ctx.questionId ?? null,
            agentName: ctx.agentName,
            taskId,
            version,
            fields,
          });
          output = JSON.stringify(result);
        }
      } else if (name === 'add_comment') {
        const taskId = asString(args.task_id);
        const body = typeof args.body === 'string' ? args.body : '';
        if (!taskId) {
          output = errorJson('invalid_arguments', 'task_id обязателен.');
        } else {
          const result = await commentAssistantTask({
            workspaceId: ctx.workspaceId,
            workerId: ctx.workerId ?? null,
            questionId: ctx.questionId ?? null,
            agentName: ctx.agentName,
            taskId,
            body,
          });
          output = JSON.stringify(result);
        }
      } else if (name === 'delete_task') {
        const taskId = asString(args.task_id);
        const version = typeof args.version === 'number' ? args.version : NaN;
        if (
          !taskId ||
          !Number.isInteger(version) ||
          typeof ctx.chatId !== 'number' ||
          typeof ctx.telegramUserId !== 'number'
        ) {
          output = errorJson('invalid_arguments', 'task_id, version и контекст чата обязательны.');
        } else {
          const result = await requestAssistantTaskDeletion({
            workspaceId: ctx.workspaceId,
            questionId: ctx.questionId ?? null,
            threadId: ctx.threadId ?? null,
            chatId: ctx.chatId,
            messageThreadId: ctx.messageThreadId ?? null,
            telegramUserId: ctx.telegramUserId,
            workerId: ctx.workerId ?? null,
            agentName: ctx.agentName,
            taskId,
            version,
          });
          if (result.ok) {
            pendingDeletion = {
              id: result.pending_id,
              taskId: result.task_id,
              fullId: result.task_full_id,
              title: result.task_title,
            };
            output = JSON.stringify({
              ...result,
              requires_confirmation: true,
              message:
                'Удаление НЕ выполнено: пользователь должен подтвердить его в чате ответом «подтверждаю» (или «отмена»).',
            });
          } else {
            output = JSON.stringify(result);
          }
        }
      } else {
        const result = await executeDataTool(name as AssistantToolName, args);
        output = JSON.stringify(result);
      }
      resultCache.set(cacheKey, output);
      return output;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка инструмента.';
      return errorJson('tool_failed', message.slice(0, 250));
    }
  }

  return {
    definitions,
    generatedFiles,
    get pendingDeletion() {
      return pendingDeletion;
    },
    execute,
  };
}
