// src/lib/server/assistant/deletions.ts
// Очередь подтверждаемых удалений задач ассистентом (service-only таблица).

import { createServerClient } from '../../../../lib/supabase';

function db(): any {
  return createServerClient() as any;
}

export interface AssistantPendingDeletion {
  id: string;
  workspace_id: string;
  question_id: string | null;
  thread_id: string | null;
  chat_id: number;
  message_thread_id: number | null;
  requester_telegram_user_id: number;
  requester_worker_id: string;
  task_id: string | null;
  task_full_id: string | null;
  task_title: string | null;
  task_version: number;
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'failed';
  error: string | null;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
}

export async function createPendingDeletion(params: {
  workspaceId: string;
  questionId: string | null;
  threadId: string | null;
  chatId: number;
  messageThreadId: number | null;
  telegramUserId: number;
  workerId: string;
  taskId: string;
  taskFullId: string | null;
  taskTitle: string;
  taskVersion: number;
}): Promise<{ ok: true; pending: AssistantPendingDeletion } | { ok: false; error: string }> {
  const { data, error } = await db()
    .from('assistant_pending_deletions')
    .insert({
      workspace_id: params.workspaceId,
      question_id: params.questionId,
      thread_id: params.threadId,
      chat_id: params.chatId,
      message_thread_id: params.messageThreadId,
      requester_telegram_user_id: params.telegramUserId,
      requester_worker_id: params.workerId,
      task_id: params.taskId,
      task_full_id: params.taskFullId,
      task_title: params.taskTitle,
      task_version: params.taskVersion,
      status: 'pending',
    })
    .select('*')
    .single();
  if (error || !data?.id) {
    console.error('[Assistant] pending deletion create failed:', error?.code ?? 'db_error');
    return { ok: false, error: 'database_error' };
  }
  return { ok: true, pending: data as AssistantPendingDeletion };
}

export async function getPendingDeletionById(
  id: string,
): Promise<AssistantPendingDeletion | null> {
  const { data, error } = await db()
    .from('assistant_pending_deletions')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) {
    console.error('[Assistant] pending deletion load failed:', error.code ?? 'db_error');
    return null;
  }
  return (data as AssistantPendingDeletion | null) ?? null;
}

export async function findPendingDeletionForConfirmation(params: {
  workspaceId: string;
  chatId: number;
  telegramUserId: number;
  taskFullIdHint?: string | null;
}): Promise<AssistantPendingDeletion | null> {
  const { data, error } = await db()
    .from('assistant_pending_deletions')
    .select('*')
    .eq('workspace_id', params.workspaceId)
    .eq('chat_id', params.chatId)
    .eq('requester_telegram_user_id', params.telegramUserId)
    .eq('status', 'pending')
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) {
    console.error('[Assistant] pending deletion lookup failed:', error.code ?? 'db_error');
    return null;
  }
  const rows = (data ?? []) as AssistantPendingDeletion[];
  if (rows.length === 0) return null;
  const hint = String(params.taskFullIdHint ?? '').trim().toLowerCase();
  if (hint) {
    const matched = rows.find(
      (row) => typeof row.task_full_id === 'string' && row.task_full_id.toLowerCase() === hint,
    );
    if (matched) return matched;
  }
  return rows[0];
}

export async function updatePendingDeletion(
  id: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await db().from('assistant_pending_deletions').update(patch).eq('id', id);
  if (error) {
    console.error('[Assistant] pending deletion update failed:', error.code ?? 'db_error');
  }
}

export async function expirePendingDeletions(): Promise<void> {
  await db()
    .from('assistant_pending_deletions')
    .update({ status: 'expired', resolved_at: new Date().toISOString() })
    .eq('status', 'pending')
    .lt('expires_at', new Date().toISOString());
}
