// src/lib/server/assistant/tools.ts
// Read-only инструменты ассистента: KB, доска, веб и сборка файлов.
// Allowlist строится на сервере из политики/флагов; модель не может расширить набор.

import { lookup } from 'node:dns/promises';
import { searchDocs } from '../../../../lib/domain/agent/searchDocs';
import { getDoc } from '../../../../lib/domain/agent/getDoc';
import { findTasks } from '../../../../lib/domain/agent/findTasks';
import { getTasksByColumn } from '../../../../lib/domain/agent/getTasksByColumn';
import { getTaskContext } from '../../../../lib/domain/agent/getTaskContext';
import type { AgentRequestContext } from '../../../../lib/shared/mcpAuth';
import {
  createWebFetchTool,
  createWebSearchTool,
} from '../../../../supabase/functions/agent-runtime/webTools';
import {
  getAssistantToolAllowlist,
  truncateAssistantText,
  type AssistantPolicy,
  type AssistantRole,
  type AssistantToolName,
} from './policy';
import type { ProviderToolDef } from './providerTypes';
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
  webEnabled: boolean;
  filesEnabled: boolean;
  deadlineAt: number;
}

export interface AssistantToolRegistry {
  definitions: ProviderToolDef[];
  generatedFiles: GeneratedAssistantFile[];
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
    description: typeof task.description === 'string' ? truncateAssistantText(task.description, 2500) : null,
  };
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
        'Показать задачи в колонке доски (backlog/in_progress/review/done). Для сводок «что в работе/на ревью». Возвращает задачи с описанием и метаданными.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['column'],
        properties: {
          column: { type: 'string', enum: [...VALID_COLUMNS] },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Максимум задач (по умолчанию 8)' },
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
  });
  const allowed = new Set<string>(allowlist);
  const definitions: ProviderToolDef[] = [];
  const generatedFiles: GeneratedAssistantFile[] = [];

  const docDefs = docToolDefinitions();
  const boardDefs = boardToolDefinitions();
  const webOptions = {
    tavilyApiKey: process.env.TAVILY_API_KEY,
    resolveHosts: resolveNodeHosts,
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
      const limit = clampInt(args.limit, 8, 1, 20);
      const res: any = await getTasksByColumn({
        key,
        agentName,
        column: column as any,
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
    try {
      if (name === 'web_search' || name === 'web_fetch') {
        const tool = webTools[name];
        if (!tool.execute) return errorJson('tool_failed', 'Инструмент недоступен.');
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
        return JSON.stringify(safeWebResult(result));
      }
      if (isAssistantFileTool(name)) {
        if (generatedFiles.length >= 2) {
          return errorJson('file_limit', 'Можно создать не больше 2 файлов за один вопрос.');
        }
        const result = await generateAssistantFile(name, args);
        if (!result.ok) return errorJson(result.error, result.message);
        generatedFiles.push(result.file);
        return JSON.stringify({
          ok: true,
          filename: result.file.filename,
          mime_type: result.file.mimeType,
          note: 'Файл создан и будет отправлен в чат вместе с ответом. Не вызывай create_* повторно для того же файла.',
        });
      }
      const result = await executeDataTool(name as AssistantToolName, args);
      return JSON.stringify(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка инструмента.';
      return errorJson('tool_failed', message.slice(0, 250));
    }
  }

  return { definitions, generatedFiles, execute };
}
