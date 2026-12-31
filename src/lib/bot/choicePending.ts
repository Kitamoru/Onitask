// src/lib/bot/choicePending.ts — выбор участника для handoff из Telegram.
//
// Два UUID в callback_data не помещаются (лимит 64 байта), поэтому список
// кандидатов хранится в bot_choice_pending, а кнопка несёт id строки + индекс.

import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { escapeHtml, sendMessage } from '../../../lib/bot';

let client: any = null;
function db(): any {
  if (!client) {
    client = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
  }
  return client;
}

export interface ChoiceRow {
  id: string;
  kind: 'handoff_target' | 'reassign_target';
  workspace_id: string;
  task_id: string | null;
  source_worker_id: string | null;
  chat_id: number;
  telegram_user_id: number;
  message_id: number | null;
  card_message_id: number | null;
  target_worker_ids: string[];
  expires_at: string;
}

export async function createHandoffChoice(params: {
  token: string;
  taskId: string;
  workspaceId: string;
  chatId: number;
  telegramUserId: number;
  actorWorkerId: string;
  cardMessageId?: number | null;
}): Promise<{ ok: true; choiceId: string } | { ok: false; error: string }> {
  const supabase = db();
  const nowIso = new Date().toISOString();

  await supabase
    .from('bot_choice_pending')
    .delete()
    .eq('chat_id', params.chatId)
    .eq('telegram_user_id', params.telegramUserId);
  await supabase
    .from('bot_choice_pending')
    .delete()
    .eq('chat_id', params.chatId)
    .lt('expires_at', nowIso);

  const { data: task, error: taskError } = await supabase
    .from('tasks')
    .select('id, title, workspace_id')
    .eq('id', params.taskId)
    .maybeSingle();
  if (taskError || !task) return { ok: false, error: 'Задача не найдена' };

  const { data: workers, error: workersError } = await supabase
    .from('workers')
    .select('id, display_name, role')
    .eq('workspace_id', params.workspaceId)
    .eq('type', 'human')
    .eq('is_active', true)
    .neq('id', params.actorWorkerId)
    .order('display_name', { ascending: true, nullsFirst: false })
    .limit(20);
  if (workersError) {
    console.error('[choicePending] workers query failed:', workersError);
    return { ok: false, error: 'Не удалось загрузить участников' };
  }
  const list = (workers ?? []) as Array<{ id: string; display_name: string | null; role: string | null }>;
  if (list.length === 0) {
    return { ok: false, error: 'В команде нет других активных участников' };
  }

  const { data: fullIdData } = await supabase.rpc('task_full_id', { p_task_id: params.taskId });
  const fullId = String(fullIdData ?? params.taskId);
  const choiceId = randomUUID();
  const roleLabels: Record<string, string> = {
    owner: 'владелец', admin: 'админ', member: 'участник', viewer: 'наблюдатель',
  };
  const keyboard = [
    ...list.map((w, i) => [{
      text: `${(w.display_name || 'Участник').slice(0, 24)}${w.role && roleLabels[w.role] ? ` · ${roleLabels[w.role]}` : ''}`,
      callback_data: `atn:pick:${choiceId}:${i}`,
    }]),
    [{ text: 'Отмена', callback_data: `atn:cancel:${choiceId}` }],
  ];

  let messageId: number | null = null;
  try {
    const sent = await sendMessage(params.token, {
      chat_id: params.chatId,
      text: `👤 Кому передать задачу <b>${escapeHtml(fullId)}</b> «${escapeHtml(String(task.title ?? '').slice(0, 120))}»?`,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
    });
    messageId = typeof sent?.message_id === 'number' ? sent.message_id : null;
  } catch (err) {
    console.error('[choicePending] send list failed:', err);
    return { ok: false, error: 'Не удалось показать список участников' };
  }
  if (!messageId) return { ok: false, error: 'Не удалось показать список участников' };

  const { error: insertError } = await supabase.from('bot_choice_pending').insert({
    id: choiceId,
    kind: 'handoff_target',
    workspace_id: params.workspaceId,
    task_id: params.taskId,
    chat_id: params.chatId,
    telegram_user_id: params.telegramUserId,
    message_id: messageId,
    card_message_id: params.cardMessageId ?? null,
    target_worker_ids: list.map((w) => w.id),
  });
  if (insertError) {
    console.error('[choicePending] insert failed:', insertError);
    return { ok: false, error: 'Не удалось сохранить выбор участника' };
  }
  return { ok: true, choiceId };
}

export async function getChoice(choiceId: string): Promise<ChoiceRow | null> {
  const supabase = db();
  const { data, error } = await supabase
    .from('bot_choice_pending')
    .select('id, kind, workspace_id, task_id, source_worker_id, chat_id, telegram_user_id, message_id, card_message_id, target_worker_ids, expires_at')
    .eq('id', choiceId)
    .maybeSingle();
  if (error) {
    console.error('[choicePending] select failed:', error);
    return null;
  }
  if (!data) return null;
  const row = data as ChoiceRow;
  return {
    ...row,
    target_worker_ids: Array.isArray(row.target_worker_ids) ? row.target_worker_ids : [],
  };
}

export async function deleteChoice(choiceId: string): Promise<void> {
  const supabase = db();
  await supabase.from('bot_choice_pending').delete().eq('id', choiceId);
}
