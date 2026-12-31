// src/lib/server/assistant/actions.ts
// Write-действия ассистента с правами СПРОСИВШЕГО воркера.
// Не используем MCP-доменные мутации напрямую: они ограничивают агента
// авторством/исполнительством агентского воркера, а тут действует человек.
// Права проверяются тем же чистым правилом getSubtaskPermission, что в UI.

import { createServerClient } from '../../../../lib/supabase';
import { getSubtaskPermission } from '../../taskPermissions';
import { logAgentEvent } from '../../../../lib/shared/mcpAuth';
import { deleteTaskCascade, type CascadeClient } from '../../../../lib/shared/taskCascade';
import {
  createPendingDeletion,
  getPendingDeletionById,
  updatePendingDeletion,
} from './deletions';

const TITLE_MAX = 500;
const DESCRIPTION_MAX = 20_000;
const TAGS_MAX = 50;
const TAG_LENGTH_MAX = 100;
const COMMENT_MAX = 2000;
const VALID_COLUMNS = ['backlog', 'in_progress', 'review'] as const;
const VALID_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
const UPDATE_FIELDS = ['title', 'description', 'priority', 'deadline', 'tags', 'complexity'] as const;

function db(): any {
  return createServerClient() as any;
}

export interface AssistantActorRow {
  id: string;
  role: string;
  display_name: string;
}

export interface AssistantTaskWriteRow {
  id: string;
  workspace_id: string;
  parent_task_id: string | null;
  created_by: string | null;
  assigned_to: string | null;
  column: string;
  version: number;
  needs_human: boolean;
  title: string;
  description: string | null;
  priority: string;
  deadline: string | null;
  tags: string[];
  complexity: number | null;
}

const TASK_COLUMNS =
  'id, workspace_id, parent_task_id, created_by, assigned_to, column, version, ' +
  'needs_human, title, description, priority, deadline, tags, complexity';

export type AssistantActionResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; message: string; current_version?: number };

function fail(error: string, message: string, currentVersion?: number): AssistantActionResult<never> {
  return {
    ok: false,
    error,
    message,
    ...(typeof currentVersion === 'number' ? { current_version: currentVersion } : {}),
  };
}

export function canAssistantCreateOrComment(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export function getAssistantTaskPermission(
  task: Pick<AssistantTaskWriteRow, 'created_by' | 'assigned_to' | 'column'>,
  parent: { created_by: string | null; assigned_to: string | null } | null,
  actor: { id: string; role: string },
) {
  return getSubtaskPermission(task, parent, { workerId: actor.id, role: actor.role });
}

export async function loadAssistantActor(
  workspaceId: string,
  workerId: string | null | undefined,
): Promise<AssistantActorRow | null> {
  if (!workerId) return null;
  const { data, error } = await db()
    .from('workers')
    .select('id, role, display_name')
    .eq('id', workerId)
    .eq('workspace_id', workspaceId)
    .eq('type', 'human')
    .eq('is_active', true)
    .maybeSingle();
  if (error || !data?.id) return null;
  return {
    id: data.id as string,
    role: String(data.role ?? ''),
    display_name: String(data.display_name ?? ''),
  };
}

async function loadTaskRow(
  workspaceId: string,
  taskId: string,
): Promise<AssistantTaskWriteRow | null> {
  if (!taskId) return null;
  const { data, error } = await db()
    .from('tasks')
    .select(TASK_COLUMNS)
    .eq('workspace_id', workspaceId)
    .eq('id', taskId)
    .maybeSingle();
  if (error || !data?.id) return null;
  return data as AssistantTaskWriteRow;
}

async function loadParentRow(
  workspaceId: string,
  parentTaskId: string | null,
): Promise<{ created_by: string | null; assigned_to: string | null } | null> {
  if (!parentTaskId) return null;
  const { data } = await db()
    .from('tasks')
    .select('created_by, assigned_to')
    .eq('workspace_id', workspaceId)
    .eq('id', parentTaskId)
    .maybeSingle();
  return (data as { created_by: string | null; assigned_to: string | null } | null) ?? null;
}

async function fetchTaskFullId(taskId: string): Promise<string | null> {
  try {
    const { data } = await db().rpc('task_full_id', { p_task_id: taskId });
    return typeof data === 'string' && data.trim() ? data.trim() : null;
  } catch {
    return null;
  }
}

export interface AssistantTaskSnapshot {
  id: string;
  full_id: string | null;
  title: string;
  description?: string | null;
  column: string;
  priority: string | null;
  deadline: string | null;
  tags: string[];
  complexity: number | null;
  version: number;
  updated_at?: string | null;
}

function toTaskSnapshot(row: AssistantTaskWriteRow, fullId: string | null): AssistantTaskSnapshot {
  return {
    id: row.id,
    full_id: fullId,
    title: row.title,
    description: row.description,
    column: row.column,
    priority: row.priority ?? null,
    deadline: row.deadline ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    complexity: row.complexity ?? null,
    version: row.version,
  };
}

function parseDeadline(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) return undefined;
  return new Date(raw).toISOString();
}

function parseTags(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > TAGS_MAX) return null;
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const tag = item.trim();
    if (!tag || tag.length > TAG_LENGTH_MAX) return null;
    tags.push(tag);
  }
  return tags;
}

export function buildAssistantTaskPatch(
  fields: Record<string, unknown>,
): { ok: true; patch: Record<string, unknown> } | { ok: false; message: string } {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    if (!(UPDATE_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, message: 'Поле ' + key + ' нельзя менять через ассистента.' };
    }
  }
  if (fields.title !== undefined) {
    if (typeof fields.title !== 'string') return { ok: false, message: 'title должен быть строкой.' };
    const title = fields.title.trim();
    if (!title || title.length > TITLE_MAX) {
      return { ok: false, message: 'title должен быть от 1 до ' + TITLE_MAX + ' символов.' };
    }
    patch.title = title;
  }
  if (fields.description !== undefined) {
    if (typeof fields.description !== 'string') {
      return { ok: false, message: 'description должен быть строкой.' };
    }
    const description = fields.description.trim();
    if (!description || description.length > DESCRIPTION_MAX) {
      return {
        ok: false,
        message: 'description должен быть от 1 до ' + DESCRIPTION_MAX + ' символов.',
      };
    }
    patch.description = description;
  }
  if (fields.priority !== undefined) {
    if (
      typeof fields.priority !== 'string' ||
      !(VALID_PRIORITIES as readonly string[]).includes(fields.priority)
    ) {
      return { ok: false, message: 'priority: low | medium | high | critical.' };
    }
    patch.priority = fields.priority;
  }
  if (fields.deadline !== undefined) {
    const deadline = parseDeadline(fields.deadline);
    if (deadline === undefined) {
      return { ok: false, message: 'deadline должен быть ISO-датой или null.' };
    }
    patch.deadline = deadline;
  }
  if (fields.tags !== undefined) {
    const tags = parseTags(fields.tags);
    if (tags === null) {
      return { ok: false, message: 'tags: массив строк (до ' + TAGS_MAX + ' шт.).' };
    }
    patch.tags = tags;
  }
  if (fields.complexity !== undefined) {
    if (fields.complexity !== 1 && fields.complexity !== 2 && fields.complexity !== 3) {
      return { ok: false, message: 'complexity: 1, 2 или 3.' };
    }
    patch.complexity = fields.complexity;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, message: 'Не передано ни одного изменяемого поля.' };
  }
  return { ok: true, patch };
}

export async function createAssistantTask(params: {
  workspaceId: string;
  workerId: string | null;
  questionId: string | null;
  agentName: string;
  input: Record<string, unknown>;
}): Promise<AssistantActionResult<{ task: AssistantTaskSnapshot }>> {
  try {
    const actor = await loadAssistantActor(params.workspaceId, params.workerId);
    if (!actor || !canAssistantCreateOrComment(actor.role)) {
      return fail('forbidden', 'Нет прав на создание задачи в этой доске.');
    }
    const input = params.input;
    if (typeof input.title !== 'string' || !input.title.trim()) {
      return fail('invalid_arguments', 'title обязателен.');
    }
    const title = input.title.trim();
    if (title.length > TITLE_MAX) {
      return fail('invalid_arguments', 'title длиннее ' + TITLE_MAX + ' символов.');
    }
    let description: string | null = null;
    if (input.description !== undefined && input.description !== null) {
      if (typeof input.description !== 'string') {
        return fail('invalid_arguments', 'description должен быть строкой.');
      }
      description = input.description.trim() || null;
      if (description && description.length > DESCRIPTION_MAX) {
        return fail('invalid_arguments', 'description длиннее ' + DESCRIPTION_MAX + ' символов.');
      }
    }
    let column: string | null = null;
    if (input.column !== undefined && input.column !== null) {
      if (
        typeof input.column !== 'string' ||
        !(VALID_COLUMNS as readonly string[]).includes(input.column)
      ) {
        return fail('invalid_arguments', 'column: backlog | in_progress | review.');
      }
      column = input.column;
    }
    let priority: string = 'medium';
    if (input.priority !== undefined && input.priority !== null) {
      if (
        typeof input.priority !== 'string' ||
        !(VALID_PRIORITIES as readonly string[]).includes(input.priority)
      ) {
        return fail('invalid_arguments', 'priority: low | medium | high | critical.');
      }
      priority = input.priority;
    }
    let deadline: string | null = null;
    if (input.deadline !== undefined && input.deadline !== null) {
      if (typeof input.deadline !== 'string' || Number.isNaN(Date.parse(input.deadline))) {
        return fail('invalid_arguments', 'deadline должен быть ISO-датой.');
      }
      deadline = new Date(input.deadline).toISOString();
    }
    let tags: string[] = [];
    if (input.tags !== undefined && input.tags !== null) {
      const parsed = parseTags(input.tags);
      if (parsed === null) {
        return fail('invalid_arguments', 'tags: массив строк (до ' + TAGS_MAX + ' шт.).');
      }
      tags = parsed;
    }
    let complexity: number | null = null;
    if (input.complexity !== undefined && input.complexity !== null) {
      if (input.complexity !== 1 && input.complexity !== 2 && input.complexity !== 3) {
        return fail('invalid_arguments', 'complexity: 1, 2 или 3.');
      }
      complexity = input.complexity;
    }

    const supabase = db();
    const { data: created, error } = await supabase
      .from('tasks')
      .insert({
        workspace_id: params.workspaceId,
        title,
        description,
        column: column ?? 'backlog',
        priority,
        deadline,
        tags,
        complexity,
        is_inbox: !column,
        created_by: actor.id,
        source: 'bot',
      })
      .select('id')
      .single();
    if (error || !created?.id) {
      console.error('[Assistant] create task failed:', error?.code ?? 'db_error');
      return fail('database_error', 'Не удалось создать задачу.');
    }
    const row = await loadTaskRow(params.workspaceId, created.id as string);
    if (!row) return fail('database_error', 'Задача создана, но не читается.');
    const fullId = await fetchTaskFullId(row.id);
    await logAgentEvent(
      params.workspaceId,
      params.agentName,
      'create_task',
      row.id,
      'Created task via assistant: ' + title,
      {
        via: 'assistant',
        question_id: params.questionId,
        actor_worker_id: actor.id,
        actor_role: actor.role,
        full_id: fullId,
      },
      null,
    );
    return { ok: true, task: toTaskSnapshot(row, fullId) };
  } catch (err) {
    console.error('[Assistant] create task error:', err instanceof Error ? err.message : 'unknown');
    return fail('database_error', 'Не удалось создать задачу.');
  }
}

export async function updateAssistantTask(params: {
  workspaceId: string;
  workerId: string | null;
  questionId: string | null;
  agentName: string;
  taskId: string;
  version: number;
  fields: Record<string, unknown>;
}): Promise<AssistantActionResult<{ task: AssistantTaskSnapshot; updated_fields: string[] }>> {
  try {
    const actor = await loadAssistantActor(params.workspaceId, params.workerId);
    if (!actor) return fail('forbidden', 'Нет активного участника доски для этого действия.');
    const task = await loadTaskRow(params.workspaceId, params.taskId);
    if (!task) return fail('task_not_found', 'Задача не найдена в этой доске.');
    const parent = await loadParentRow(params.workspaceId, task.parent_task_id);
    const permission = getAssistantTaskPermission(task, parent, actor);
    if (!permission.canEdit) {
      return fail('forbidden', 'У спросившего нет прав изменять эту задачу.');
    }
    if (!Number.isInteger(params.version)) {
      return fail('invalid_arguments', 'version обязателен (целое число).');
    }
    if (task.version !== params.version) {
      return fail(
        'version_conflict',
        'Задача изменилась с момента чтения — перечитайте её и повторите.',
        task.version,
      );
    }
    const built = buildAssistantTaskPatch(params.fields);
    if (!built.ok) return fail('invalid_arguments', built.message);
    const patch = built.patch;
    const updatedFields = Object.keys(patch);
    const before: Record<string, unknown> = { version: task.version };
    for (const field of updatedFields) {
      before[field] = (task as unknown as Record<string, unknown>)[field] ?? null;
    }

    const supabase = db();
    const nowIso = new Date().toISOString();
    const { data: updatedRows, error } = await supabase
      .from('tasks')
      .update({ ...patch, updated_at: nowIso })
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.taskId)
      .eq('version', params.version)
      .select('id');
    if (error) {
      console.error('[Assistant] update task failed:', error.code ?? 'db_error');
      return fail('database_error', 'Не удалось изменить задачу.');
    }
    if (!updatedRows || updatedRows.length === 0) {
      const fresh = await loadTaskRow(params.workspaceId, params.taskId);
      return fail(
        'version_conflict',
        'Задача изменилась с момента чтения — перечитайте её и повторите.',
        fresh?.version,
      );
    }
    const row = await loadTaskRow(params.workspaceId, params.taskId);
    if (!row) return fail('database_error', 'Задача изменена, но не читается.');
    const fullId = await fetchTaskFullId(row.id);
    await logAgentEvent(
      params.workspaceId,
      params.agentName,
      'update_task',
      row.id,
      'Updated task fields via assistant: ' + updatedFields.join(', '),
      {
        via: 'assistant',
        question_id: params.questionId,
        actor_worker_id: actor.id,
        actor_role: actor.role,
        updated_fields: updatedFields,
        full_id: fullId,
      },
      before,
    );
    return {
      ok: true,
      task: { ...toTaskSnapshot(row, fullId), updated_at: nowIso },
      updated_fields: updatedFields,
    };
  } catch (err) {
    console.error('[Assistant] update task error:', err instanceof Error ? err.message : 'unknown');
    return fail('database_error', 'Не удалось изменить задачу.');
  }
}

export async function commentAssistantTask(params: {
  workspaceId: string;
  workerId: string | null;
  questionId: string | null;
  agentName: string;
  taskId: string;
  body: string;
}): Promise<AssistantActionResult<{ comment_id: string; task_full_id: string | null }>> {
  try {
    const actor = await loadAssistantActor(params.workspaceId, params.workerId);
    if (!actor || !canAssistantCreateOrComment(actor.role)) {
      return fail('forbidden', 'Нет прав комментировать задачи в этой доске.');
    }
    const body = typeof params.body === 'string' ? params.body.trim() : '';
    if (!body || body.length > COMMENT_MAX) {
      return fail('invalid_arguments', 'Комментарий должен быть от 1 до ' + COMMENT_MAX + ' символов.');
    }
    const task = await loadTaskRow(params.workspaceId, params.taskId);
    if (!task) return fail('task_not_found', 'Задача не найдена в этой доске.');
    const authorName = (actor.display_name || 'Участник').trim().slice(0, 100);
    const { data: created, error } = await db()
      .from('task_comments')
      .insert({
        workspace_id: params.workspaceId,
        task_id: task.id,
        author_id: actor.id,
        author_name: authorName,
        author_type: 'human',
        body,
        source: 'telegram',
      })
      .select('id')
      .single();
    if (error || !created?.id) {
      console.error('[Assistant] add comment failed:', error?.code ?? 'db_error');
      return fail('database_error', 'Не удалось добавить комментарий.');
    }
    const fullId = await fetchTaskFullId(task.id);
    await logAgentEvent(
      params.workspaceId,
      params.agentName,
      'add_comment',
      task.id,
      'Commented on task via assistant: ' + task.title,
      {
        via: 'assistant',
        question_id: params.questionId,
        actor_worker_id: actor.id,
        actor_role: actor.role,
        comment_id: created.id,
        body_length: body.length,
        full_id: fullId,
      },
      null,
    );
    return { ok: true, comment_id: created.id as string, task_full_id: fullId };
  } catch (err) {
    console.error('[Assistant] add comment error:', err instanceof Error ? err.message : 'unknown');
    return fail('database_error', 'Не удалось добавить комментарий.');
  }
}

export async function requestAssistantTaskDeletion(params: {
  workspaceId: string;
  questionId: string | null;
  threadId: string | null;
  chatId: number;
  messageThreadId: number | null;
  telegramUserId: number;
  workerId: string | null;
  agentName: string;
  taskId: string;
  version: number;
}): Promise<
  AssistantActionResult<{
    pending_id: string;
    task_id: string;
    task_full_id: string | null;
    task_title: string;
  }>
> {
  try {
    const actor = await loadAssistantActor(params.workspaceId, params.workerId);
    if (!actor) return fail('forbidden', 'Нет активного участника доски для этого действия.');
    const task = await loadTaskRow(params.workspaceId, params.taskId);
    if (!task) return fail('task_not_found', 'Задача не найдена в этой доске.');
    const parent = await loadParentRow(params.workspaceId, task.parent_task_id);
    const permission = getAssistantTaskPermission(task, parent, actor);
    if (!permission.canDelete) {
      return fail('forbidden', 'У спросившего нет прав удалить эту задачу.');
    }
    if (!Number.isInteger(params.version)) {
      return fail('invalid_arguments', 'version обязателен (целое число).');
    }
    if (task.version !== params.version) {
      return fail(
        'version_conflict',
        'Задача изменилась с момента чтения — перечитайте её и повторите.',
        task.version,
      );
    }
    const fullId = await fetchTaskFullId(task.id);
    const created = await createPendingDeletion({
      workspaceId: params.workspaceId,
      questionId: params.questionId,
      threadId: params.threadId,
      chatId: params.chatId,
      messageThreadId: params.messageThreadId,
      telegramUserId: params.telegramUserId,
      workerId: actor.id,
      taskId: task.id,
      taskFullId: fullId,
      taskTitle: task.title,
      taskVersion: task.version,
    });
    if (!created.ok) return fail('database_error', 'Не удалось создать запрос на удаление.');
    return {
      ok: true,
      pending_id: created.pending.id,
      task_id: task.id,
      task_full_id: fullId,
      task_title: task.title,
    };
  } catch (err) {
    console.error('[Assistant] delete request error:', err instanceof Error ? err.message : 'unknown');
    return fail('database_error', 'Не удалось создать запрос на удаление.');
  }
}

export async function confirmAssistantDeletion(params: {
  pendingId: string;
  workspaceId: string;
  telegramUserId: number;
  agentName: string;
}): Promise<
  AssistantActionResult<{ task_id: string; task_full_id: string | null; task_title: string }>
> {
  const pending = await getPendingDeletionById(params.pendingId);
  if (
    !pending ||
    pending.workspace_id !== params.workspaceId ||
    pending.requester_telegram_user_id !== params.telegramUserId
  ) {
    return fail('pending_not_found', 'Запрос на удаление не найден.');
  }
  if (pending.status !== 'pending') {
    return fail('pending_not_pending', 'Запрос на удаление уже обработан.');
  }
  if (Date.parse(pending.expires_at) <= Date.now()) {
    await updatePendingDeletion(pending.id, {
      status: 'expired',
      resolved_at: new Date().toISOString(),
      error: 'expired',
    });
    return fail('pending_expired', 'Время на подтверждение истекло — попросите удалить задачу заново.');
  }
  const finishFailed = async (error: string, message: string) => {
    await updatePendingDeletion(pending.id, {
      status: 'failed',
      error,
      resolved_at: new Date().toISOString(),
    });
    return fail(error, message);
  };

  try {
    const actor = await loadAssistantActor(pending.workspace_id, pending.requester_worker_id);
    if (!actor) return await finishFailed('forbidden', 'Нет активного участника доски для удаления.');
    if (!pending.task_id) {
      return await finishFailed('task_not_found', 'Задача уже удалена или не найдена.');
    }
    const task = await loadTaskRow(pending.workspace_id, pending.task_id);
    if (!task) {
      return await finishFailed('task_not_found', 'Задача уже удалена или не найдена.');
    }
    const parent = await loadParentRow(pending.workspace_id, task.parent_task_id);
    const permission = getAssistantTaskPermission(task, parent, actor);
    if (!permission.canDelete) {
      return await finishFailed('forbidden', 'У спросившего нет прав удалить эту задачу.');
    }
    if (task.version !== pending.task_version) {
      return await finishFailed(
        'version_conflict',
        'Задача изменилась после запроса — попросите удалить её заново.',
      );
    }
    const supabase = db();
    const snapshot = {
      id: task.id,
      title: task.title,
      column: task.column,
      version: task.version,
      created_by: task.created_by,
      assigned_to: task.assigned_to,
    };
    const cascade = await deleteTaskCascade(supabase as unknown as CascadeClient, task.id);
    if (cascade.error) {
      return await finishFailed('database_error', 'Не удалось удалить задачу.');
    }
    await logAgentEvent(
      pending.workspace_id,
      params.agentName,
      'delete_task',
      null,
      'Deleted task via assistant: ' + task.title,
      {
        via: 'assistant',
        question_id: pending.question_id,
        pending_deletion_id: pending.id,
        actor_worker_id: actor.id,
        actor_role: actor.role,
        deleted_task_id: task.id,
        full_id: pending.task_full_id,
        version: task.version,
        subtask_ids: cascade.subtaskIds,
        relation_ids: cascade.relationIds,
      },
      snapshot,
    );
    await updatePendingDeletion(pending.id, {
      status: 'confirmed',
      error: null,
      resolved_at: new Date().toISOString(),
    });
    return {
      ok: true,
      task_id: task.id,
      task_full_id: pending.task_full_id,
      task_title: pending.task_title ?? task.title,
    };
  } catch (err) {
    console.error('[Assistant] confirm deletion error:', err instanceof Error ? err.message : 'unknown');
    return await finishFailed('database_error', 'Не удалось удалить задачу.');
  }
}
