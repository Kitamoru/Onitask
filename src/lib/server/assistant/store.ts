// src/lib/server/assistant/store.ts
// Треды, сообщения и очередь вопросов ассистента (service-only таблицы).

import { createServerClient } from '../../../../lib/supabase';
import type { AssistantAccessMode, AssistantAudience, AssistantPolicy } from './policy';

function db(): any {
  return createServerClient() as any;
}

export interface AssistantQuestionRow {
  id: string;
  workspace_id: string;
  connector_id: string;
  chat_id: number;
  thread_id: string | null;
  telegram_update_id: number | null;
  telegram_user_id: number;
  worker_id: string | null;
  role: string;
  question: string;
  reply_to_message_id: number | null;
  message_thread_id: number | null;
  policy: AssistantPolicy;
  audience: AssistantAudience;
  access_mode: AssistantAccessMode;
  web_enabled: boolean;
  files_enabled: boolean;
  status: 'pending' | 'processing' | 'done' | 'failed' | 'skipped';
  attempts: number;
  error: string | null;
  answer_message_id: number | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface AssistantThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

export async function resolveAssistantThread(params: {
  workspaceId: string;
  chatId: number;
  questionMessageId: number;
  replyToMessageId?: number | null;
  telegramThreadId?: number | null;
}): Promise<{ threadId: string } | null> {
  const supabase = db();
  let threadId: string | null = null;

  if (params.replyToMessageId) {
    const { data: parent } = await supabase
      .from('assistant_messages')
      .select('thread_id')
      .eq('chat_id', params.chatId)
      .eq('telegram_message_id', params.replyToMessageId)
      .maybeSingle();
    if (parent?.thread_id) {
      const { data: thread } = await supabase
        .from('assistant_threads')
        .select('id, workspace_id')
        .eq('id', parent.thread_id)
        .maybeSingle();
      if (thread?.id && thread.workspace_id === params.workspaceId) {
        threadId = thread.id as string;
      }
    }
  }

  if (!threadId && params.telegramThreadId !== null && params.telegramThreadId !== undefined) {
    const { data } = await supabase
      .from('assistant_threads')
      .select('id')
      .eq('workspace_id', params.workspaceId)
      .eq('chat_id', params.chatId)
      .eq('telegram_thread_id', params.telegramThreadId)
      .order('updated_at', { ascending: false })
      .limit(1);
    const row = Array.isArray(data) ? data[0] : data;
    if (row?.id) threadId = row.id as string;
  }

  if (!threadId) {
    const { data: created, error } = await supabase
      .from('assistant_threads')
      .insert({
        workspace_id: params.workspaceId,
        chat_id: params.chatId,
        telegram_thread_id: params.telegramThreadId ?? null,
        root_message_id: params.questionMessageId,
      })
      .select('id')
      .single();
    if (error || !created?.id) {
      console.error('[Assistant] thread create failed:', error?.code ?? 'db_error');
      return null;
    }
    threadId = created.id as string;
  }

  await supabase
    .from('assistant_threads')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', threadId);
  return { threadId };
}

export async function insertAssistantUserMessage(params: {
  threadId: string;
  workspaceId: string;
  chatId: number;
  telegramMessageId: number;
  telegramUserId: number;
  workerId: string | null;
  content: string;
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { data, error } = await db()
    .from('assistant_messages')
    .insert({
      thread_id: params.threadId,
      workspace_id: params.workspaceId,
      chat_id: params.chatId,
      telegram_message_id: params.telegramMessageId,
      role: 'user',
      telegram_user_id: params.telegramUserId,
      worker_id: params.workerId,
      content: params.content,
      metadata: {},
    })
    .select('id')
    .single();
  if (error || !data?.id) {
    console.error('[Assistant] user message insert failed:', error?.code ?? 'db_error');
    return { ok: false, error: error?.code === '23505' ? 'duplicate' : 'database_error' };
  }
  return { ok: true, id: data.id as string };
}

export async function insertAssistantQuestion(params: {
  workspaceId: string;
  connectorId: string;
  chatId: number;
  threadId: string | null;
  telegramUpdateId: number;
  telegramUserId: number;
  workerId: string | null;
  role: string;
  question: string;
  replyToMessageId: number;
  messageThreadId: number | null;
  policy: AssistantPolicy;
  audience: AssistantAudience;
  accessMode: AssistantAccessMode;
  webEnabled: boolean;
  filesEnabled: boolean;
  metadata?: Record<string, unknown>;
}): Promise<{ ok: true; id: string } | { ok: false; duplicate?: boolean; error: string }> {
  const { data, error } = await db()
    .from('assistant_questions')
    .insert({
      workspace_id: params.workspaceId,
      connector_id: params.connectorId,
      chat_id: params.chatId,
      thread_id: params.threadId,
      telegram_update_id: params.telegramUpdateId,
      telegram_user_id: params.telegramUserId,
      worker_id: params.workerId,
      role: params.role,
      question: params.question,
      reply_to_message_id: params.replyToMessageId,
      message_thread_id: params.messageThreadId,
      policy: params.policy,
      audience: params.audience,
      access_mode: params.accessMode,
      web_enabled: params.webEnabled,
      files_enabled: params.filesEnabled,
      status: 'pending',
      metadata: params.metadata ?? {},
    })
    .select('id')
    .single();
  if (error || !data?.id) {
    console.error('[Assistant] question insert failed:', error?.code ?? 'db_error');
    if (error?.code === '23505') return { ok: false, duplicate: true, error: 'duplicate' };
    return { ok: false, error: 'database_error' };
  }
  return { ok: true, id: data.id as string };
}

export async function claimAssistantQuestion(
  questionId: string | null = null,
): Promise<AssistantQuestionRow | null> {
  const { data, error } = await db().rpc('claim_assistant_question', {
    p_question_id: questionId,
  });
  if (error) {
    console.error('[Assistant] claim failed:', error.code ?? error.message ?? 'db_error');
    return null;
  }
  const row = Array.isArray(data) ? data[0] : data;
  return (row as AssistantQuestionRow | null) ?? null;
}

export async function findNextPendingAssistantQuestionId(): Promise<string | null> {
  const { data, error } = await db()
    .from('assistant_questions')
    .select('id')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) return null;
  const row = Array.isArray(data) ? data[0] : data;
  return row?.id ?? null;
}

export async function getAssistantThreadMessages(
  threadId: string,
  excludeMessageIds: string[] = [],
  limit = 30,
): Promise<AssistantThreadMessage[]> {
  const { data, error } = await db()
    .from('assistant_messages')
    .select('id, role, content, created_at')
    .eq('thread_id', threadId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('[Assistant] history load failed:', error.code ?? 'db_error');
    return [];
  }
  const excluded = new Set(excludeMessageIds);
  const rows = ((data ?? []) as AssistantThreadMessage[]).filter(
    (row) =>
      !excluded.has(row.id) &&
      (row.role === 'user' || row.role === 'assistant') &&
      typeof row.content === 'string',
  );
  return rows.reverse();
}

export async function insertAssistantAnswerMessage(params: {
  threadId: string | null;
  workspaceId: string;
  chatId: number;
  telegramMessageId: number | null;
  content: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  if (!params.threadId) return;
  const { error } = await db().from('assistant_messages').insert({
    thread_id: params.threadId,
    workspace_id: params.workspaceId,
    chat_id: params.chatId,
    telegram_message_id: params.telegramMessageId,
    role: 'assistant',
    content: params.content,
    metadata: params.metadata ?? {},
  });
  if (error) {
    console.error('[Assistant] answer message insert failed:', error.code ?? 'db_error');
  }
  await db()
    .from('assistant_threads')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', params.threadId);
}

export async function updateAssistantQuestion(
  questionId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await db().from('assistant_questions').update(patch).eq('id', questionId);
  if (error) {
    console.error('[Assistant] question update failed:', error.code ?? 'db_error');
  }
}

export async function deleteOldAssistantThreads(): Promise<void> {
  await db()
    .from('assistant_threads')
    .delete()
    .lt('updated_at', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
}
