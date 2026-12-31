// src/lib/bot/attentionActionHandler.ts — callback-действия из карточек
// «Требует внимания» в Telegram-чате (es:/q:/cp:/atn:).
//
// Всегда отвечает на callback_query; права: активный human-воркер workspace +
// отношение к задаче (owner/admin или создатель/ревьюер/исполнитель). Логика
// действий — в общих серверных хелперах (те же, что у TWA-роутов).

import { createClient } from '@supabase/supabase-js';
import {
  answerCallbackQuery,
  editMessageReplyMarkup,
  editMessageText,
  escapeHtml,
} from '../../../lib/bot';
import { resolveProfileId } from './workspaceResolver';
import { createTextPending } from './textPending';
import { createHandoffChoice, deleteChoice, getChoice } from './choicePending';
import {
  answerEscalation,
  type ServerActionResult,
} from '../server/escalationAnswer';
import { applyCheckpointDecision, handoffEscalation } from '../server/escalationActions';
import {
  releaseFailedTask,
  resumeStoppedTask,
  releaseStoppedTask,
  retryFailedTask,
} from '../server/attentionActionHandlers';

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TaskRow {
  id: string;
  workspace_id: string;
  title: string | null;
  column: string;
  needs_human: boolean | null;
  escalation_reason: string | null;
  created_by: string | null;
  reviewer_id: string | null;
  assigned_to: string | null;
}

interface Actor {
  profileId: string;
  workerId: string;
  role: string | null;
}

export function isAttentionCallbackData(data: string): boolean {
  return (
    data.startsWith('es:') ||
    data.startsWith('q:') ||
    data.startsWith('cp:') ||
    data.startsWith('atn:')
  );
}

function isRelated(actor: Actor, task: TaskRow): boolean {
  return (
    actor.role === 'owner' ||
    actor.role === 'admin' ||
    actor.workerId === task.created_by ||
    actor.workerId === task.reviewer_id ||
    actor.workerId === task.assigned_to
  );
}

async function loadTask(supabase: any, taskId: string): Promise<TaskRow | null> {
  const { data, error } = await supabase
    .from('tasks')
    .select('id, workspace_id, title, column, needs_human, escalation_reason, created_by, reviewer_id, assigned_to')
    .eq('id', taskId)
    .maybeSingle();
  if (error) {
    console.error('[attentionAction] task query failed:', error);
    return null;
  }
  return (data as TaskRow | null) ?? null;
}

async function resolveActor(
  supabase: any,
  telegramUserId: number,
  workspaceId: string,
): Promise<Actor | null> {
  const profileId = await resolveProfileId(telegramUserId);
  if (!profileId) return null;
  const { data, error } = await supabase
    .from('workers')
    .select('id, role')
    .eq('source_id', profileId)
    .eq('workspace_id', workspaceId)
    .eq('type', 'human')
    .eq('is_active', true)
    .maybeSingle();
  if (error) {
    console.error('[attentionAction] worker query failed:', error);
    return null;
  }
  if (!data) return null;
  return { profileId, workerId: data.id as string, role: (data.role as string | null) ?? null };
}

async function taskFullId(supabase: any, taskId: string): Promise<string> {
  try {
    const { data } = await supabase.rpc('task_full_id', { p_task_id: taskId });
    return String(data ?? '') || taskId;
  } catch {
    return taskId;
  }
}

async function removeKeyboard(
  token: string,
  chatId: number,
  messageId: number | undefined,
): Promise<void> {
  if (!messageId) return;
  try {
    await editMessageReplyMarkup(token, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
  } catch (err) {
    console.warn('[attentionAction] editMessageReplyMarkup failed:', err);
  }
}

function resultErrorMessage(res: Extract<ServerActionResult, { ok: false }>): string {
  return res.message || 'Не удалось выполнить действие';
}

export async function handleAttentionCallback(params: {
  token: string;
  callbackQueryId: string;
  data: string;
  telegramUserId: number | undefined;
  chatId: number;
  messageId: number | undefined;
}): Promise<void> {
  const { token, callbackQueryId, data, telegramUserId, chatId, messageId } = params;
  const answer = async (opts?: { text?: string; show_alert?: boolean }) => {
    try {
      await answerCallbackQuery(token, { callback_query_id: callbackQueryId, ...opts });
    } catch (err) {
      console.warn('[attentionAction] answerCallbackQuery failed:', err);
    }
  };

  if (typeof telegramUserId !== 'number') {
    await answer({ text: 'Профиль не найден. Начните с /start.', show_alert: true });
    return;
  }

  const supabase = db();
  const parts = data.split(':');
  const prefix = parts[0];

  // ── es:answer:<task> / es:handoff:<task> / q:a:<task> ─────────────────────
  if (prefix === 'es' || prefix === 'q') {
    const action = parts[1];
    const taskId = parts[2];
    if (!taskId || !UUID_RE.test(taskId)) {
      await answer({ text: 'Неверный формат кнопки', show_alert: true });
      return;
    }
    const task = await loadTask(supabase, taskId);
    if (!task) {
      await answer({ text: 'Задача не найдена', show_alert: true });
      await removeKeyboard(token, chatId, messageId);
      return;
    }
    const actor = await resolveActor(supabase, telegramUserId, task.workspace_id);
    if (!actor || !isRelated(actor, task)) {
      await answer({ text: 'Нет доступа к этой задаче', show_alert: true });
      return;
    }
    const isClosed = task.needs_human !== true || task.column === 'done';
    const fullId = await taskFullId(supabase, taskId);
    const title = escapeHtml(String(task.title ?? '').slice(0, 120));

    if (prefix === 'q' && action === 'a') {
      if (isClosed || task.escalation_reason !== 'insufficient_context') {
        await answer({ text: 'Вопрос уже закрыт', show_alert: true });
        await removeKeyboard(token, chatId, messageId);
        return;
      }
      const created = await createTextPending({
        token,
        kind: 'question_answer',
        workspaceId: task.workspace_id,
        taskId,
        chatId,
        telegramUserId,
        cardMessageId: messageId ?? null,
        promptText:
          `💬 Ответ на вопрос агента по задаче <b>${escapeHtml(fullId)}</b> «${title}»\n` +
          'Напишите ответ следующим сообщением (в течение 15 минут).\n' +
          'Отменить — /cancel. Не отправляйте пароли, токены и другие секреты.',
        placeholder: 'Ответ агенту…',
      });
      if (!created.ok) {
        await answer({ text: created.error, show_alert: true });
        return;
      }
      await answer({ text: 'Напишите ответ следующим сообщением' });
      return;
    }

    if (action === 'answer') {
      if (isClosed) {
        await answer({ text: 'Пункт уже обработан', show_alert: true });
        await removeKeyboard(token, chatId, messageId);
        return;
      }
      if (task.escalation_reason === 'checkpoint') {
        await answer({ text: 'Это контрольная точка — используйте кнопки карточки', show_alert: true });
        return;
      }
      if (task.escalation_reason === 'insufficient_context') {
        await answer({ text: 'Это вопрос агента — используйте кнопку «Ответить» на карточке вопроса', show_alert: true });
        return;
      }
      const created = await createTextPending({
        token,
        kind: 'escalation_answer',
        workspaceId: task.workspace_id,
        taskId,
        chatId,
        telegramUserId,
        cardMessageId: messageId ?? null,
        promptText:
          `✍️ Ответ агенту по задаче <b>${escapeHtml(fullId)}</b> «${title}»\n` +
          'Напишите ответ следующим сообщением (можно ответить на это сообщение или просто написать текстом в течение 15 минут).\n' +
          'Отменить — /cancel. Не отправляйте пароли, токены и другие секреты.',
        placeholder: 'Ответ агенту…',
      });
      if (!created.ok) {
        await answer({ text: created.error, show_alert: true });
        return;
      }
      await answer({ text: 'Напишите ответ следующим сообщением' });
      return;
    }

    if (action === 'handoff') {
      // es:handoff:<task>
      if (isClosed) {
        await answer({ text: 'Пункт уже обработан', show_alert: true });
        await removeKeyboard(token, chatId, messageId);
        return;
      }
      if (task.escalation_reason === 'checkpoint') {
        await answer({ text: 'Для контрольной точки передача человеку недоступна', show_alert: true });
        return;
      }
      if (task.escalation_reason === 'insufficient_context') {
        await answer({ text: 'Это вопрос агента — ответьте на него', show_alert: true });
        return;
      }
      const created = await createHandoffChoice({
        token,
        taskId,
        workspaceId: task.workspace_id,
        chatId,
        telegramUserId,
        actorWorkerId: actor.workerId,
        cardMessageId: messageId ?? null,
      });
      if (!created.ok) {
        await answer({ text: created.error, show_alert: true });
        return;
      }
      await answer({ text: 'Выберите участника' });
      return;
    }

    await answer({ text: 'Неверный формат кнопки', show_alert: true });
    return;
  }

  // ── cp:<continue|accept|return|stop>:<task> ───────────────────────────────
  if (prefix === 'cp') {
    const action = parts[1];
    const taskId = parts[2];
    if (
      !taskId ||
      !UUID_RE.test(taskId) ||
      !['continue', 'accept', 'return', 'stop'].includes(action)
    ) {
      await answer({ text: 'Неверный формат кнопки', show_alert: true });
      return;
    }
    const task = await loadTask(supabase, taskId);
    if (!task) {
      await answer({ text: 'Задача не найдена', show_alert: true });
      await removeKeyboard(token, chatId, messageId);
      return;
    }
    const actor = await resolveActor(supabase, telegramUserId, task.workspace_id);
    if (!actor || !isRelated(actor, task)) {
      await answer({ text: 'Нет доступа к этой задаче', show_alert: true });
      return;
    }
    const isClosed = task.needs_human !== true || task.column === 'done' || task.escalation_reason !== 'checkpoint';
    if (isClosed) {
      await answer({ text: 'Контрольная точка уже закрыта', show_alert: true });
      await removeKeyboard(token, chatId, messageId);
      return;
    }
    if (action === 'return') {
      const fullId = await taskFullId(supabase, taskId);
      const title = escapeHtml(String(task.title ?? '').slice(0, 120));
      const created = await createTextPending({
        token,
        kind: 'checkpoint_return',
        workspaceId: task.workspace_id,
        taskId,
        chatId,
        telegramUserId,
        cardMessageId: messageId ?? null,
        promptText:
          `↩️ Причина возврата по задаче <b>${escapeHtml(fullId)}</b> «${title}»\n` +
          'Напишите комментарий следующим сообщением (в течение 15 минут).\n' +
          'Отменить — /cancel. Не отправляйте пароли, токены и другие секреты.',
        placeholder: 'Причина возврата…',
      });
      if (!created.ok) {
        await answer({ text: created.error, show_alert: true });
        return;
      }
      await answer({ text: 'Напишите причину возврата следующим сообщением' });
      return;
    }
    const res = await applyCheckpointDecision({
      supabase,
      profileId: actor.profileId,
      taskId,
      action,
      comment: null,
    });
    if (!res.ok) {
      await answer({ text: resultErrorMessage(res), show_alert: true });
      if (res.code === 'item_not_current' || res.code === 'task_not_found' || res.code === 'checkpoint_not_found') {
        await removeKeyboard(token, chatId, messageId);
      }
      return;
    }
    await removeKeyboard(token, chatId, messageId);
    await answer({
      text:
        action === 'continue'
          ? 'Выполнение продолжено'
          : action === 'accept'
            ? 'Результат принят'
            : 'Выполнение остановлено',
    });
    return;
  }

  // ── atn:pick / atn:cancel ─────────────────────────────────────────────────
  if (prefix === 'atn' && (parts[1] === 'pick' || parts[1] === 'cancel')) {
    const choiceId = parts[2];
    const idxRaw = parts[3];
    if (!choiceId || !UUID_RE.test(choiceId)) {
      await answer({ text: 'Неверный формат кнопки', show_alert: true });
      return;
    }
    const row = await getChoice(choiceId);
    if (
      !row ||
      Number(row.chat_id) !== chatId ||
      Number(row.telegram_user_id) !== telegramUserId ||
      new Date(row.expires_at).getTime() <= Date.now()
    ) {
      if (row && new Date(row.expires_at).getTime() <= Date.now()) await deleteChoice(choiceId);
      await answer({ text: 'Выбор устарел — нажмите кнопку в карточке ещё раз', show_alert: true });
      return;
    }
    if (parts[1] === 'cancel') {
      await deleteChoice(choiceId);
      if (row.message_id) {
        try {
          await editMessageText(token, {
            chat_id: chatId,
            message_id: row.message_id,
            text: 'Выбор участника отменён.',
            reply_markup: { inline_keyboard: [] },
          });
        } catch (err) {
          console.warn('[attentionAction] cancel edit failed:', err);
        }
      }
      await answer({ text: 'Отменено' });
      return;
    }
    if (row.kind !== 'handoff_target' || !row.task_id) {
      await answer({ text: 'Переназначение из чата пока недоступно — откройте TWA', show_alert: true });
      return;
    }
    const idx = Number(idxRaw);
    const targetWorkerId = Number.isInteger(idx) ? row.target_worker_ids[idx] : undefined;
    if (!targetWorkerId) {
      await answer({ text: 'Участник не найден', show_alert: true });
      return;
    }
    const task = await loadTask(supabase, row.task_id);
    if (!task) {
      await deleteChoice(choiceId);
      await answer({ text: 'Задача не найдена', show_alert: true });
      return;
    }
    const actor = await resolveActor(supabase, telegramUserId, task.workspace_id);
    if (!actor || !isRelated(actor, task)) {
      await answer({ text: 'Нет доступа к этой задаче', show_alert: true });
      return;
    }
    const { data: target } = await supabase
      .from('workers')
      .select('display_name')
      .eq('id', targetWorkerId)
      .maybeSingle();
    const targetName = String(target?.display_name ?? 'участник');
    const res = await handoffEscalation({
      supabase,
      profileId: actor.profileId,
      taskId: task.id,
      targetWorkerId,
    });
    if (!res.ok) {
      await answer({ text: resultErrorMessage(res), show_alert: true });
      if (res.status === 404 || res.status === 409) {
        await deleteChoice(choiceId);
        if (row.message_id) {
          try {
            await editMessageText(token, {
              chat_id: chatId,
              message_id: row.message_id,
              text: `⚠️ ${escapeHtml(resultErrorMessage(res))}`,
              reply_markup: { inline_keyboard: [] },
            });
          } catch { /* best effort */ }
        }
        await removeKeyboard(token, chatId, row.card_message_id ?? undefined);
      }
      return;
    }
    await deleteChoice(choiceId);
    if (row.message_id) {
      try {
        await editMessageText(token, {
          chat_id: chatId,
          message_id: row.message_id,
          text: `✅ Задача передана: ${escapeHtml(targetName)}`,
          reply_markup: { inline_keyboard: [] },
        });
      } catch (err) {
        console.warn('[attentionAction] pick edit failed:', err);
      }
    }
    await removeKeyboard(token, chatId, row.card_message_id ?? undefined);
    await answer({ text: 'Передано' });
    return;
  }

  // ── atn:retry|relf|resume|rels:<ref> ─────────────────────────────────────
  if (prefix === 'atn') {
    const action = parts[1];
    const refId = parts[2];
    if (
      !refId ||
      !UUID_RE.test(refId) ||
      !['retry', 'relf', 'resume', 'rels'].includes(action)
    ) {
      await answer({ text: 'Неверный формат кнопки', show_alert: true });
      return;
    }

    let task: TaskRow | null = null;
    let workspaceId: string | null = null;

    if (action === 'retry') {
      task = await loadTask(supabase, refId);
      workspaceId = task?.workspace_id ?? null;
    } else if (action === 'relf') {
      const { data: run } = await supabase
        .from('agent_runs')
        .select('id, task_id, workspace_id')
        .eq('id', refId)
        .maybeSingle();
      if (!run?.workspace_id) {
        await answer({ text: 'Пункт уже обработан', show_alert: true });
        await removeKeyboard(token, chatId, messageId);
        return;
      }
      workspaceId = run.workspace_id as string;
      if (run.task_id) task = await loadTask(supabase, run.task_id as string);
    } else {
      const { data: exec } = await supabase
        .from('task_executions')
        .select('id, task_id, workspace_id')
        .eq('id', refId)
        .maybeSingle();
      if (exec?.workspace_id) {
        workspaceId = exec.workspace_id as string;
        if (exec.task_id) task = await loadTask(supabase, exec.task_id as string);
      } else {
        task = await loadTask(supabase, refId);
        workspaceId = task?.workspace_id ?? null;
      }
    }

    if (!workspaceId || !task) {
      await answer({ text: 'Задача не найдена', show_alert: true });
      await removeKeyboard(token, chatId, messageId);
      return;
    }
    const actor = await resolveActor(supabase, telegramUserId, workspaceId);
    if (!actor || !isRelated(actor, task)) {
      await answer({ text: 'Нет доступа к этой задаче', show_alert: true });
      return;
    }

    let res: ServerActionResult;
    let successText = 'Готово';
    if (action === 'retry') {
      res = await retryFailedTask({
        supabase,
        profileId: actor.profileId,
        workspaceId,
        taskId: task.id,
      });
      successText = 'Задача запущена повторно';
    } else if (action === 'relf') {
      res = await releaseFailedTask({
        supabase,
        profileId: actor.profileId,
        workspaceId,
        refId,
      });
      successText = 'Задача снята с агента';
    } else if (action === 'resume') {
      res = await resumeStoppedTask({
        supabase,
        profileId: actor.profileId,
        workspaceId,
        refId,
      });
      const name = res.ok ? (res.data?.target_agent_name as string | undefined) : undefined;
      successText = name ? `Задача продолжена · ${name}` : 'Задача продолжена';
    } else {
      res = await releaseStoppedTask({
        supabase,
        profileId: actor.profileId,
        workspaceId,
        refId,
      });
      successText = 'Задача снята с агента';
    }

    if (!res.ok) {
      await answer({ text: resultErrorMessage(res), show_alert: true });
      if (
        res.code === 'item_not_current' ||
        res.code === 'task_not_found' ||
        res.code === 'nothing_to_release' ||
        res.code === 'conflict'
      ) {
        await removeKeyboard(token, chatId, messageId);
      }
      return;
    }
    await removeKeyboard(token, chatId, messageId);
    await answer({ text: successText });
    return;
  }

  await answer({ text: 'Неверный формат кнопки', show_alert: true });
}
