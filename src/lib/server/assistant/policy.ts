// src/lib/server/assistant/policy.ts
// Чистые правила ассистента доски: роли, лимиты, allowlist инструментов,
// очистка упоминания, обрезка истории/текста. Без БД и сети — легко тестировать.

export type AssistantPolicy = 'kb_only' | 'kb_and_board';
export type AssistantAudience = 'members' | 'admins';
export type AssistantRole = 'owner' | 'admin' | 'member';
export type AssistantAccessMode = 'read_only' | 'edit' | 'edit_delete';

export const ASSISTANT_DEFAULTS = {
  maxQuestionChars: 2000,
  minIntervalMs: 10_000,
  maxPerHour: 20,
  maxToolCalls: 6,
  maxWriteCalls: 3,
  maxWebSearchCalls: 1,
  maxWebFetchCalls: 1,
  timeoutMs: 30_000,
  historyLimit: 10,
  maxHistoryChars: 6000,
  maxAnswerChars: 3900,
  maxToolResultChars: 8000,
  maxFiles: 2,
  maxFileBytes: 10 * 1024 * 1024,
  maxCompletionTokens: 4000,
} as const;

export const ASSISTANT_POLICIES: AssistantPolicy[] = ['kb_only', 'kb_and_board'];
export const ASSISTANT_AUDIENCES: AssistantAudience[] = ['members', 'admins'];
export const ASSISTANT_ACCESS_MODES: AssistantAccessMode[] = [
  'read_only',
  'edit',
  'edit_delete',
];

export function isAssistantAccessMode(value: unknown): value is AssistantAccessMode {
  return (
    value === 'read_only' ||
    value === 'edit' ||
    value === 'edit_delete'
  );
}

export function isAssistantRoleAllowed(
  role: string | null | undefined,
  audience: AssistantAudience,
): boolean {
  if (role !== 'owner' && role !== 'admin' && role !== 'member') return false;
  if (audience === 'admins') return role === 'owner' || role === 'admin';
  return true;
}

export function isAssistantChatType(chatType: string | null | undefined): boolean {
  return chatType === 'group' || chatType === 'supergroup';
}

export const ASSISTANT_TOOL_NAMES = [
  'search_docs',
  'get_doc',
  'find_tasks',
  'get_tasks_by_column',
  'get_task_context',
  'get_task_comments',
  'get_subtasks',
  'get_task_relations',
  'search_workspace',
  'read_task_attachment',
  'get_sprints',
  'get_active_sprint',
  'get_sprint_report',
  'suggest_sprint_scope',
  'list_task_templates',
  'create_task_template',
  'apply_task_template',
  'list_recurring_tasks',
  'create_recurring_task',
  'cancel_recurring_task',
  'query_board_analytics',
  'create_report',
  'save_report',
  'list_reports',
  'schedule_report',
  'list_report_schedules',
  'cancel_report_schedule',
  'create_task',
  'update_task',
  'add_comment',
  'delete_task',
  'web_search',
  'web_fetch',
  'create_xlsx',
  'create_docx',
  'create_pdf',
  'create_pptx',
] as const;

export type AssistantToolName = (typeof ASSISTANT_TOOL_NAMES)[number];

export function getAssistantToolAllowlist(params: {
  policy: AssistantPolicy;
  webEnabled: boolean;
  filesEnabled: boolean;
  accessMode?: AssistantAccessMode;
  role?: AssistantRole;
}): AssistantToolName[] {
  const names: AssistantToolName[] = ['search_docs', 'get_doc'];
  const accessMode = params.accessMode ?? 'read_only';
  if (params.policy === 'kb_and_board') {
    names.push('find_tasks', 'get_tasks_by_column', 'get_task_context', 'get_task_comments', 'get_subtasks', 'get_task_relations', 'search_workspace', 'read_task_attachment', 'get_sprints', 'get_active_sprint', 'get_sprint_report', 'suggest_sprint_scope', 'list_task_templates', 'list_recurring_tasks', 'query_board_analytics', 'create_report', 'save_report', 'list_reports', 'schedule_report', 'list_report_schedules', 'cancel_report_schedule');
    if (params.role === 'owner' || params.role === 'admin') {
      names.push('create_task_template', 'create_recurring_task', 'cancel_recurring_task');
    }
    if (accessMode === 'edit' || accessMode === 'edit_delete') {
      names.push('create_task', 'update_task', 'add_comment', 'apply_task_template');
    }
    if (accessMode === 'edit_delete') {
      names.push('delete_task');
    }
  }
  if (params.webEnabled) {
    names.push('web_search', 'web_fetch');
  }
  if (params.filesEnabled) {
    names.push('create_xlsx', 'create_docx', 'create_pdf', 'create_pptx');
  }
  return names;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Убрать упоминание бота из текста вопроса (остальные упоминания не трогаем). */
export function stripAssistantMention(text: string, botUsername: string | null): string {
  let result = String(text ?? '');
  if (botUsername) {
    result = result.replace(new RegExp('@' + escapeRegExp(botUsername) + '\\b', 'gi'), ' ');
  } else {
    result = result.replace(/^\s*@[A-Za-z0-9_]{3,}\s+/, ' ');
  }
  return result
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface AssistantHistoryItem {
  role: string;
  content: string;
  created_at?: string;
}

/**
 * Обрезает историю треда: не больше maxMessages последних сообщений и
 * не больше maxChars суммарно (самое новое сообщение может быть усечено).
 * Возвращает сообщения в хронологическом порядке.
 */
export function trimAssistantHistory<T extends AssistantHistoryItem>(
  messages: T[],
  maxMessages: number = ASSISTANT_DEFAULTS.historyLimit,
  maxChars: number = ASSISTANT_DEFAULTS.maxHistoryChars,
): T[] {
  const slice = messages.slice(-Math.max(0, maxMessages));
  const kept: T[] = [];
  let total = 0;
  for (let i = slice.length - 1; i >= 0; i -= 1) {
    if (total >= maxChars) break;
    const remaining = maxChars - total;
    const original = String(slice[i].content ?? '');
    if (!original) continue;
    const isNewest = kept.length === 0;
    if (original.length <= remaining) {
      kept.push({ ...slice[i], content: original });
      total += original.length;
      continue;
    }
    if (isNewest) {
      kept.push({ ...slice[i], content: original.slice(0, remaining) });
      total = maxChars;
    }
    break;
  }
  return kept.reverse();
}

export function truncateAssistantText(text: string, maxChars: number): string {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  return value.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

/** Нормализация роли из workers (только допустимые строки). */
export function normalizeAssistantRole(role: unknown): AssistantRole | null {
  return role === 'owner' || role === 'admin' || role === 'member' ? role : null;
}
