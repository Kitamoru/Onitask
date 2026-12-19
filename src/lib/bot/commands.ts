// src/lib/bot/commands.ts — Команды бота
// /task [text|voice] — создание задачи
// /event [text|voice] — создание события
// /summary — сводка на сегодня (события + задачи с дедлайном)
// /call FULL_ID — просмотр задачи
// /backlog — задачи без исполнителя
// /help — справка
//
// Reactions: 👀 при начале, ✅ при успехе, ❌ при ошибке

import { createClient } from '@supabase/supabase-js';
import {
  sendRichMessage,
  sendChatAction,
  setMessageReaction,
  buildTaskCard,
  escapeHtml,
} from '../../../lib/bot';
import type { TaskCardData } from '../../../lib/bot';
import { handleTextTask, handleVoiceTask } from './taskHandler';
import { handleEventCommand } from './eventHandler';
import { handleSummaryCommand } from './summaryHandler';
import type { Message } from '../../../types/telegram';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const MAX_MESSAGE_LENGTH = 4096;

const HELP_HTML =
  `<b>📖 Команды:</b>\n` +
  `/task — создать задачу (текст или голос)\n` +
  `/event — создать событие в календаре (текст или голос)\n` +
  `/summary — сводка на сегодня: события и задачи с дедлайном\n` +
  `/call TASK-123 — показать задачу\n` +
  `/backlog — задачи без исполнителя\n` +
  `/chat — привязать чат к доске (в группе, для администратора)\n` +
  `/help — справка`;

// /event не требует доски: календарь привязан к профилю, а не к workspace.
export const COMMANDS_REQUIRING_WORKSPACE = ['task', 'backlog'];
export const WORKSPACE_FREE_COMMANDS = ['start', 'help'];

/**
 * Route a command message to the appropriate handler.
 */
export async function handleCommand(
  msg: Message,
  command: string,
  args: string,
  workspaceId: string
): Promise<{ handled: boolean }> {
  const chatId = msg.chat.id;
  const messageId = msg.message_id;

  switch (command) {
    case 'task':
    case 'create-task': // alias
      if (msg.voice || msg.audio) {
        await handleVoiceTaskWithReaction(msg, workspaceId, messageId);
      } else if (args && /^[A-Z]+-\d+$/i.test(args)) {
        // Пользователь перепутал с lookup
        await sendRichMessage(BOT_TOKEN!, {
          chat_id: chatId,
          rich_message: {
            html: `🔍 Для просмотра задачи используйте <b>/call ${escapeHtml(args.toUpperCase())}</b>`,
          },
        });
        await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
      } else if (args) {
        await handleTextTaskWithReaction(msg, args, workspaceId, messageId);
      } else {
        await sendRichMessage(BOT_TOKEN!, {
          chat_id: chatId,
          rich_message: {
            html:
              '📝 Пришлите текст или голосовое сообщение для создания задачи.\n' +
              'Или <b>/call TASK-123</b> — показать задачу.',
          },
        });
      }
      return { handled: true };

    case 'call':
    case 'run-task': // alias
      if (args && /^[A-Z]+-\d+$/i.test(args)) {
        await handleTaskLookupWithReaction(
          chatId,
          args.toUpperCase(),
          messageId,
          msg.message_thread_id
        );
      } else {
        await sendRichMessage(BOT_TOKEN!, {
          chat_id: chatId,
          rich_message: {
            html: '📝 Введите ID задачи, например: <b>/call ALPHA-123</b>',
          },
        });
      }
      return { handled: true };

    case 'summary':
      // Один путь для /summary: команда живёт только здесь, роутер её вызывает
      // до резолза доски — сводка личная (календарь по профилю, задачи по всем
      // моим воркерам).
      await handleSummaryCommand(msg);
      return { handled: true };

    case 'backlog':
      await handleBacklogCommand(chatId, workspaceId);
      return { handled: true };

    case 'event':
      // Один путь для /event: команда живёт только здесь, роутер её вызывает.
      // args — текст после команды; приходит пустым, когда событие описано
      // следующим сообщением (после нажатия кнопки).
      await handleEventCommand(msg, args);
      return { handled: true };

    case 'help':
      await handleHelp(chatId);
      return { handled: true };

    default:
      return { handled: false };
  }
}

async function handleTextTaskWithReaction(
  msg: Message,
  text: string,
  workspaceId: string,
  messageId: number
): Promise<void> {
  const chatId = msg.chat.id;
  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});
  await sendChatAction(BOT_TOKEN!, { chat_id: chatId, action: 'typing' }).catch(() => {});
  await handleTextTask(msg, text, workspaceId);
}

async function handleVoiceTaskWithReaction(
  msg: Message,
  workspaceId: string,
  messageId: number
): Promise<void> {
  const chatId = msg.chat.id;
  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});
  await sendChatAction(BOT_TOKEN!, { chat_id: chatId, action: 'typing' }).catch(() => {});
  await handleVoiceTask(msg, workspaceId);
}

async function handleTaskLookupWithReaction(
  chatId: number,
  fullId: string,
  messageId: number,
  threadId?: number
): Promise<void> {
  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});

  try {
    const { data: taskId, error } = await supabase.rpc('find_task_by_full_id', {
      p_full_id: fullId,
    });

    if (error || !taskId) {
      await sendRichMessage(BOT_TOKEN!, {
        chat_id: chatId,
        message_thread_id: threadId,
        rich_message: { html: `Задача ${escapeHtml(fullId)} не найдена.` },
      });
      await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
      return;
    }

    // §6.2d: единый шаблон карточки (как в /call webhook и taskHandler) —
    // RPC отдаёт description, assignedByName и reviewerName (087).
    const { data: cardData, error: cardErr } = await supabase.rpc(
      'get_task_card_data',
      { p_task_id: taskId }
    );

    if (cardErr || !cardData) {
      await sendRichMessage(BOT_TOKEN!, {
        chat_id: chatId,
        message_thread_id: threadId,
        rich_message: { html: `Не удалось загрузить задачу ${escapeHtml(fullId)}.` },
      });
      await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
      return;
    }

    const taskCard = buildTaskCard(cardData as TaskCardData, 'lookup');
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      message_thread_id: threadId,
      rich_message: { html: taskCard.text },
      reply_markup: taskCard.replyMarkup,
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '✅').catch(() => {});
  } catch (err) {
    console.error('[Bot Commands] handleTaskLookup error:', err);
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: { html: `⚠️ Ошибка при поиске задачи ${escapeHtml(fullId)}.` },
    });
    await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
  }
}

async function handleBacklogCommand(chatId: number, workspaceId: string): Promise<void> {
  if (!workspaceId) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: { html: '⚠️ Сначала выберите рабочее пространство.' },
    });
    return;
  }

  const { data: ws } = await supabase
    .from('workspaces')
    .select('task_prefix, name, slug')
    .eq('id', workspaceId)
    .maybeSingle();

  const { data: tasks, error } = await supabase
    .from('tasks')
    .select('id, title, task_number, column, priority')
    .eq('workspace_id', workspaceId)
    .is('assigned_to', null)
    .neq('column', 'done')
    .order('created_at', { ascending: false })
    .limit(15);

  if (error) {
    console.error('[Bot Commands] backlog error:', error);
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: { html: '⚠️ Не удалось загрузить список задач.' },
    });
    return;
  }

  if (!tasks || tasks.length === 0) {
    await sendRichMessage(BOT_TOKEN!, {
      chat_id: chatId,
      rich_message: { html: '📥 Нет задач без исполнителя.' },
    });
    return;
  }

  const prefix = ws?.task_prefix || '?';
  const boardName = ws?.name || ws?.slug || '';

  const lines = tasks.map((t) => {
    const fullId = `${prefix}-${t.task_number}`;
    const pri =
      t.priority === 'high' ? '🔴' : t.priority === 'low' ? '🟢' : '🟡';
    return `${pri} <b>${escapeHtml(fullId)}</b> — ${escapeHtml(t.title || '')}`;
  });

  await sendRichMessage(BOT_TOKEN!, {
    chat_id: chatId,
    rich_message: {
      html:
        `📥 <b>Без исполнителя</b> · ${escapeHtml(boardName)}\n\n` +
        lines.join('\n'),
    },
  });
}

async function handleHelp(chatId: number): Promise<void> {
  await sendRichMessage(BOT_TOKEN!, {
    chat_id: chatId,
    rich_message: { html: HELP_HTML.slice(0, MAX_MESSAGE_LENGTH) },
  });
}
