// src/lib/bot/textPending.ts — ожидание текстового ввода бота.
//
// Покрывает ответ на decision/question и комментарий возврата контрольной
// точки. Одна активная строка на (chat_id, telegram_user_id); TTL 15 минут.
// Ответ принимается реплаем на промпт или следующим обычным сообщением в ЛС.

import { createClient } from '@supabase/supabase-js';
import { answerEscalation } from '../server/escalationAnswer';
import { applyCheckpointDecision } from '../server/escalationActions';
import { resolveProfileId } from './workspaceResolver';
import { editMessageReplyMarkup, editMessageText, escapeHtml, sendMessage } from '../../../lib/bot';

export type TextPendingKind = 'escalation_answer' | 'checkpoint_return' | 'question_answer';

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

export async function clearTextPending(chatId: number, telegramUserId: number): Promise<void> {
  const supabase = db();
  await supabase
    .from('bot_input_pending')
    .delete()
    .eq('chat_id', chatId)
    .eq('telegram_user_id', telegramUserId);
}

export async function clearReviewFixPendingForUser(chatId: number, telegramUserId: number): Promise<void> {
  const supabase = db();
  await supabase
    .from('bot_review_fix_pending')
    .delete()
    .eq('chat_id', chatId)
    .eq('telegram_user_id', telegramUserId);
}

/** /cancel: снять оба вида текстового ожидания в личном чате. */
export async function clearAllTextPending(chatId: number, telegramUserId: number): Promise<void> {
  await clearTextPending(chatId, telegramUserId);
  await clearReviewFixPendingForUser(chatId, telegramUserId);
}

export async function createTextPending(params: {
  token: string;
  kind: TextPendingKind;
  workspaceId: string;
  taskId: string;
  chatId: number;
  telegramUserId: number;
  cardMessageId?: number | null;
  promptText: string;
  placeholder?: string;
}): Promise<{ ok: true; promptMessageId: number } | { ok: false; error: string }> {
  const supabase = db();
  const nowIso = new Date().toISOString();

  // Одно ожидание на пользователя: новое заменяет старое (включая review-fix).
  await clearAllTextPending(params.chatId, params.telegramUserId);
  await supabase
    .from('bot_input_pending')
    .delete()
    .eq('chat_id', params.chatId)
    .lt('expires_at', nowIso);

  let promptMessageId: number | null = null;
  try {
    const sent = await sendMessage(params.token, {
      chat_id: params.chatId,
      text: params.promptText,
      parse_mode: 'HTML',
      reply_markup: {
        force_reply: true,
        input_field_placeholder: params.placeholder ?? 'Ответ агенту…',
      },
    });
    promptMessageId = typeof sent?.message_id === 'number' ? sent.message_id : null;
  } catch (err) {
    console.error('[textPending] send prompt failed:', err);
    return { ok: false, error: 'Не удалось отправить запрос' };
  }
  if (!promptMessageId) return { ok: false, error: 'Не удалось отправить запрос' };

  const { error } = await supabase.from('bot_input_pending').insert({
    kind: params.kind,
    workspace_id: params.workspaceId,
    task_id: params.taskId,
    chat_id: params.chatId,
    telegram_user_id: params.telegramUserId,
    prompt_message_id: promptMessageId,
    card_message_id: params.cardMessageId ?? null,
  });
  if (error) {
    console.error('[textPending] insert failed:', error);
    return { ok: false, error: 'Не удалось сохранить ожидание ответа' };
  }
  return { ok: true, promptMessageId };
}

interface PendingRow {
  id: string;
  kind: TextPendingKind;
  workspace_id: string;
  task_id: string;
  chat_id: number;
  telegram_user_id: number;
  prompt_message_id: number;
  card_message_id: number | null;
  expires_at: string;
}

async function recordTelemetry(params: {
  supabase: any;
  workspaceId: string;
  taskId: string;
  telegramUserId: number;
  actorWorkerId: string;
  action: 'escalation_answer' | 'question_answer' | 'checkpoint_return';
  via: 'reply' | 'next_message';
}): Promise<void> {
  try {
    await params.supabase.from('agent_events').insert({
      workspace_id: params.workspaceId,
      tool: 'bot_command',
      agent_name: `telegram_user_${params.telegramUserId}`,
      task_id: params.taskId,
      summary: params.action,
      metadata: {
        action: params.action,
        via: params.via,
        task_id: params.taskId,
        actor_worker_id: params.actorWorkerId,
      },
    });
  } catch (err) {
    console.warn('[textPending] telemetry insert failed:', err);
  }
}

/**
 * Потребляет текст как ответ на активный pending. Возвращает true, если
 * сообщение было обработано (или принадлежало pending, но не прошло проверки).
 */
export async function consumeTextPending(params: {
  token: string;
  chatId: number;
  telegramUserId: number;
  text: string;
  replyToMessageId?: number | null;
  isEdited?: boolean;
}): Promise<boolean> {
  if (params.isEdited) return false;
  const raw = params.text.trim();
  if (!raw) return false;

  const supabase = db();
  const nowIso = new Date().toISOString();

  // Ленивая очистка истёкших строк этого пользователя.
  await supabase
    .from('bot_input_pending')
    .delete()
    .eq('chat_id', params.chatId)
    .eq('telegram_user_id', params.telegramUserId)
    .lt('expires_at', nowIso);

  const baseSelect =
    'id, kind, workspace_id, task_id, chat_id, telegram_user_id, prompt_message_id, card_message_id, expires_at';
  let row: PendingRow | null = null;
  if (params.replyToMessageId) {
    const { data: replyRaw, error: replyError } = await supabase
      .from('bot_input_pending')
      .select(baseSelect)
      .eq('chat_id', params.chatId)
      .eq('prompt_message_id', params.replyToMessageId)
      .maybeSingle();
    if (replyError) {
      console.error('[textPending] select by reply failed:', replyError);
      return false;
    }
    row = (replyRaw as PendingRow | null) ?? null;
    // Реплай на чужой промпт не перехватываем (страховка для групп).
    if (row && Number(row.telegram_user_id) !== params.telegramUserId) return false;
  }
  // Нет реплая на промпт (или реплай на другое сообщение) — следующее обычное
  // сообщение этого пользователя в чате, пока pending активен.
  if (!row) {
    const { data: ownerRaw, error: ownerError } = await supabase
      .from('bot_input_pending')
      .select(baseSelect)
      .eq('chat_id', params.chatId)
      .eq('telegram_user_id', params.telegramUserId)
      .maybeSingle();
    if (ownerError) {
      console.error('[textPending] select by owner failed:', ownerError);
      return false;
    }
    row = (ownerRaw as PendingRow | null) ?? null;
  }
  if (!row) return false;
  if (Number(row.telegram_user_id) !== params.telegramUserId) return false;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await supabase.from('bot_input_pending').delete().eq('id', row.id);
    return false;
  }

  const via: 'reply' | 'next_message' =
    params.replyToMessageId && Number(params.replyToMessageId) === Number(row.prompt_message_id)
      ? 'reply'
      : 'next_message';

  const finishPrompt = async (text: string) => {
    try {
      await editMessageText(params.token, {
        chat_id: params.chatId,
        message_id: row.prompt_message_id,
        text,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
      });
    } catch (err) {
      console.warn('[textPending] edit prompt failed:', err);
    }
  };
  const removeCardKeyboard = async () => {
    if (!row.card_message_id) return;
    try {
      await editMessageReplyMarkup(params.token, {
        chat_id: params.chatId,
        message_id: row.card_message_id,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (err) {
      console.warn('[textPending] remove card keyboard failed:', err);
    }
  };
  const deletePending = async () => {
    await supabase.from('bot_input_pending').delete().eq('id', row.id);
  };
  const leavePendingWithMessage = async (text: string) => {
    try {
      await sendMessage(params.token, { chat_id: params.chatId, text });
    } catch (err) {
      console.warn('[textPending] send message failed:', err);
    }
  };

  if (raw.length > 2000) {
    await leavePendingWithMessage('Ответ слишком длинный — максимум 2000 символов.');
    return true;
  }

  const profileId = await resolveProfileId(params.telegramUserId);
  if (!profileId) {
    await deletePending();
    await finishPrompt('⛔ Профиль не найден. Начните с /start.');
    return true;
  }
  const { data: worker, error: workerError } = await supabase
    .from('workers')
    .select('id, role')
    .eq('source_id', profileId)
    .eq('workspace_id', row.workspace_id)
    .eq('type', 'human')
    .eq('is_active', true)
    .maybeSingle();
  if (workerError) console.error('[textPending] worker query failed:', workerError);
  if (!worker) {
    await deletePending();
    await finishPrompt('⛔ Нет доступа к этой задаче.');
    return true;
  }

  const { data: fullIdData } = await supabase.rpc('task_full_id', { p_task_id: row.task_id });
  const fullId = String(fullIdData ?? '');

  if (row.kind === 'escalation_answer' || row.kind === 'question_answer') {
    const res = await answerEscalation({
      supabase,
      profileId,
      workspaceId: row.workspace_id,
      taskId: row.task_id,
      answer: raw,
    });
    if (!res.ok) {
      if (res.status >= 500) {
        await leavePendingWithMessage('Не удалось отправить ответ, попробуйте ещё раз.');
        return true;
      }
      await deletePending();
      await finishPrompt(`⚠️ ${escapeHtml(res.message)}`);
      if (res.status === 404 || res.status === 409) await removeCardKeyboard();
      return true;
    }
    await deletePending();
    const alreadyResolved = res.data?.already_resolved === true;
    if (alreadyResolved) {
      await finishPrompt(
        row.kind === 'question_answer'
          ? 'Вопрос уже закрыт — ответ не отправлен.'
          : 'Пункт уже обработан — ответ не отправлен.',
      );
      await removeCardKeyboard();
      return true;
    }
    await recordTelemetry({
      supabase,
      workspaceId: row.workspace_id,
      taskId: row.task_id,
      telegramUserId: params.telegramUserId,
      actorWorkerId: worker.id,
      action: row.kind === 'question_answer' ? 'question_answer' : 'escalation_answer',
      via,
    });
    await finishPrompt(
      `✅ Ответ отправлен агенту${fullId ? ` · <b>${escapeHtml(fullId)}</b>` : ''}`,
    );
    await removeCardKeyboard();
    return true;
  }

  // checkpoint_return
  const res = await applyCheckpointDecision({
    supabase,
    profileId,
    taskId: row.task_id,
    action: 'return',
    comment: raw,
  });
  if (!res.ok) {
    if (res.status >= 500) {
      await leavePendingWithMessage('Не удалось вернуть задачу, попробуйте ещё раз.');
      return true;
    }
    await deletePending();
    await finishPrompt(`⚠️ ${escapeHtml(res.message)}`);
    if (res.status === 404 || res.status === 409) await removeCardKeyboard();
    return true;
  }
  await deletePending();
  await recordTelemetry({
    supabase,
    workspaceId: row.workspace_id,
    taskId: row.task_id,
    telegramUserId: params.telegramUserId,
    actorWorkerId: worker.id,
    action: 'checkpoint_return',
    via,
  });
  await finishPrompt(
    `↩️ Задача возвращена с комментарием${fullId ? ` · <b>${escapeHtml(fullId)}</b>` : ''}`,
  );
  await removeCardKeyboard();
  return true;
}
