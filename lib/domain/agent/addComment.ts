// lib/domain/agent/addComment.ts
// add_comment — комментарий агента в ленту задачи (task_comments, миграция 076).
//
// Что НЕ делается и почему (решения 2026-12-10):
//   · квота не списывается — комментарий не меняет состояние задачи, а аудит
//     пишется с tool='add_comment', которого нет в списке квоты RPC;
//   · минутного лимита нет — иначе агент не смог бы ответить человеку в
//     рабочем диалоге;
//   · уведомление не отправляется (E1) — доставка комментариев человеку
//     остаётся на стороне ленты задачи;
//   · санитизация не нужна (E2) — комментарий рендерится текстовым узлом.
//
// Права (E3): создатель или исполнитель, БЕЗ потолка владельца ключа —
// см. assertAgentCanComment.

import { getSupabaseClient, logAgentEvent } from '../../shared/mcpAuth';
import {
  loadAgentTask,
  loadAgentTaskParent,
  requireAgentWorkerId,
  assertAgentCanComment,
} from '../../shared/agentTaskAccess';
import { invalidParams, internalError } from '../../shared/errors';
import type {
  AddCommentParams,
  AddCommentResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

const MAX_BODY_LENGTH = 2000; // CHECK task_comments_body_check
const MAX_AUTHOR_NAME_LENGTH = 100; // CHECK task_comments_author_name_check

export async function addComment(
  params: AddCommentParams & { dry_run: true },
): Promise<DomainResult<DryRunResult>>;
export async function addComment(
  params: AddCommentParams,
): Promise<DomainResult<AddCommentResult>>;
export async function addComment(
  params: AddCommentParams,
): Promise<DomainResult<AddCommentResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Валидация --------------------------------------------------------------
  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }
  if (typeof params.body !== 'string') {
    throw invalidParams('body is required (string).');
  }
  const body = params.body.trim();
  if (body.length === 0) {
    throw invalidParams('body must not be empty.');
  }
  if (body.length > MAX_BODY_LENGTH) {
    throw invalidParams(`body must be at most ${MAX_BODY_LENGTH} characters.`);
  }

  // --- Задача + права ---------------------------------------------------------
  // Чужая доска = 404 (loadAgentTask), без подтверждения существования.
  const task = await loadAgentTask(workspaceId, params.task_id);
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  assertAgentCanComment(
    task,
    await loadAgentTaskParent(workspaceId, task.parent_task_id),
    agentWorkerId,
  );

  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'add_comment',
        task_id: task.id,
        task_title: task.title,
        comment: {
          author_name: agentName.slice(0, MAX_AUTHOR_NAME_LENGTH),
          author_type: 'agent',
          body,
          source: 'mcp',
        },
      },
    };
  }

  // --- Запись -----------------------------------------------------------------
  // author_type='agent' + source='mcp' — значения уже разрешены CHECK'ами
  // task_comments (076). Эскалированная задача комментируется: комментарий не
  // меняет состояние задачи, это ответ человекам, которым она передана.
  const { data: created, error } = await supabase
    .from('task_comments')
    .insert({
      workspace_id: workspaceId,
      task_id: task.id,
      author_id: agentWorkerId,
      author_name: agentName.slice(0, MAX_AUTHOR_NAME_LENGTH),
      author_type: 'agent',
      body,
      source: 'mcp',
    })
    .select('id, created_at')
    .single();

  if (error || !created) {
    console.error('Add comment insert error:', error);
    throw internalError('Failed to add comment.');
  }

  // --- Аудит ------------------------------------------------------------------
  await logAgentEvent(
    workspaceId,
    agentName,
    'add_comment',
    task.id,
    `Commented on task: ${task.title}`,
    {
      comment_id: created.id,
      body_length: body.length,
    },
    null,
  );

  return {
    success: true,
    comment: {
      id: created.id as string,
      task_id: task.id,
      author_name: agentName.slice(0, MAX_AUTHOR_NAME_LENGTH),
      author_type: 'agent',
      body,
      created_at: created.created_at as string,
    },
  };
}
