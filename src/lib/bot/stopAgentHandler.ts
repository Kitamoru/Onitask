// src/lib/bot/stopAgentHandler.ts — ONIT-86/87: кнопка «Остановить» в
// уведомлении task_started (Telegram).
//
// Кнопка несёт только task_id (лимит callback_data 64 байта); workspace,
// исполнитель и активное исполнение резолвятся из задачи. Права проверяет RPC
// ops_cancel (автор задачи, исполнитель или owner/admin, только активный
// human-воркер воркспейса). Повторное нажатие идемпотентно.

import { createClient } from '@supabase/supabase-js';
import { answerCallbackQuery, editMessageText, escapeHtml } from '../../../lib/bot';
import { resolveProfileId } from './workspaceResolver';


/** Разбирает callback_data `st:stop:<task_uuid>`. */
export function parseStopAgentCallback(data: string): { taskId: string } | null {
  if (!data.startsWith('st:')) return null;
  const parts = data.split(':');
  if (parts.length !== 3 || parts[1] !== 'stop') return null;
  const taskId = parts[2];
  if (!taskId) return null;
  return { taskId };
}

export interface StopAgentCallbackParams {
  callbackQueryId: string;
  taskId: string;
  telegramUserId: number | undefined;
  chatId: number;
  messageId: number | undefined;
  messageText: string | null;
}

export async function handleStopAgentCallback(
  params: StopAgentCallbackParams,
): Promise<void> {
  const { callbackQueryId, taskId, telegramUserId, chatId, messageId, messageText } = params;
  const botToken = process.env.TELEGRAM_BOT_TOKEN ?? '';

  const answer = async (opts?: { text?: string; show_alert?: boolean }) => {
    try {
      await answerCallbackQuery(botToken, {
        callback_query_id: callbackQueryId,
        ...opts,
      });
    } catch (err) {
      console.warn('[Bot Webhook] stop: answerCallbackQuery failed:', err);
    }
  };

  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );

    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('id, workspace_id, title, created_by, assigned_to, column, active_claim_id')
      .eq('id', taskId)
      .maybeSingle();

    if (taskError || !task) {
      await answer({ text: 'Задача не найдена', show_alert: true });
      return;
    }

    if (typeof telegramUserId !== 'number') {
      await answer({ text: 'Профиль не найден. Начните с /start.', show_alert: true });
      return;
    }
    const profileId = await resolveProfileId(telegramUserId);
    if (!profileId) {
      await answer({ text: 'Профиль не найден. Начните с /start.', show_alert: true });
      return;
    }

    const { data: actor } = await supabase
      .from('workers')
      .select('id, display_name, role')
      .eq('source_id', profileId)
      .eq('workspace_id', task.workspace_id)
      .eq('type', 'human')
      .eq('is_active', true)
      .maybeSingle();

    if (!actor) {
      await answer({ text: 'Нет доступа к рабочей области', show_alert: true });
      return;
    }

    const editStoppedMessage = async (actorName: string | null) => {
      if (!messageId) return;
      const base = messageText || 'Задача остановлена';
      const suffix = actorName
        ? `\n\n⏹ <b>Остановлено</b>: ${escapeHtml(actorName)}`
        : '\n\n⏹ <b>Остановлено</b>';
      try {
        await editMessageText(botToken, {
          chat_id: chatId,
          message_id: messageId,
          text: `${escapeHtml(base)}${suffix}`,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] },
        });
      } catch (err) {
        console.warn('[Bot Webhook] stop: editMessageText failed:', err);
      }
    };

    let executionId =
      typeof task.active_claim_id === 'string' && task.active_claim_id
        ? task.active_claim_id
        : null;

    if (!executionId) {
      const { data: latestExec } = await supabase
        .from('task_executions')
        .select('id, status')
        .eq('task_id', taskId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestExec?.status === 'open') {
        executionId = latestExec.id as string;
      } else if (latestExec?.status === 'cancelled') {
        await answer({ text: 'Задача уже остановлена' });
        await editStoppedMessage(null);
        return;
      } else {
        await answer({ text: 'Задача сейчас не выполняется агентом', show_alert: true });
        return;
      }
    }

    const { data, error } = await (supabase as any).rpc('ops_cancel', {
      p_execution_id: executionId,
      p_actor_worker_id: actor.id,
      p_reason: null,
    });
    const result = (data ?? null) as Record<string, unknown> | null;
    const code =
      result?.error && typeof result.error === 'object'
        ? (result.error as { code?: string }).code
        : undefined;

    if (error || code) {
      const text =
        code === 'forbidden'
          ? 'Недостаточно прав: остановить может автор задачи, исполнитель или администратор'
          : code === 'claim_closed' || code === 'stale_claim'
            ? 'Задача уже не выполняется агентом'
            : 'Не удалось остановить задачу';
      await answer({ text, show_alert: true });
      return;
    }

    const actorName =
      typeof actor.display_name === 'string' && actor.display_name ? actor.display_name : null;
    await answer({ text: 'Выполнение остановлено' });
    await editStoppedMessage(actorName);
  } catch (err) {
    console.error('[Bot Webhook] stop: unexpected error', err);
    await answer({ text: 'Не удалось остановить задачу', show_alert: true });
  }
}
