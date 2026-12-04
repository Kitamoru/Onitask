// src/lib/bot/summaryHandler.ts — команда /summary: сводка на сегодня.
//
// Личная команда: календарь привязан к профилю, а задачи — к воркерам
// пользователя на всех досках, поэтому доска не выбирается (в отличие от
// /task и /backlog) и резолв workspace не нужен.
//
// События и задачи читаются из уже существующих таблиц — нового источника
// данных у сводки нет.

import { createClient } from '@supabase/supabase-js';
import { sendRichMessage, sendChatAction, setMessageReaction } from '../../../lib/bot';
import type { Message } from '../../../types/telegram';
import { resolveProfileId } from './workspaceResolver';
import {
  formatSummary,
  isAllDayOnDate,
  moscowDateKey,
  moscowDayBounds,
  type SummaryEventInput,
  type SummaryTaskInput,
} from './summary';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

interface WorkerRow {
  id: string;
  workspace_id: string;
  workspaces: { name: string | null; task_prefix: string | null } | null;
}

interface EventRow {
  title: string;
  start_at: string;
  end_at: string;
  is_all_day: boolean;
}

interface TaskRow {
  title: string;
  deadline: string;
  priority: string;
  workspace_id: string;
  task_number: number | null;
  assigned_to: string | null;
  created_by: string | null;
  reviewer_id: string | null;
}

async function fail(chatId: number, messageId: number, html: string): Promise<void> {
  await sendRichMessage(BOT_TOKEN!, { chat_id: chatId, rich_message: { html } });
  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '❌').catch(() => {});
}

/**
 * Точка входа /summary.
 *
 * Ошибка любого из запросов — это отказ, а не «частичная сводка»: молча
 * показать задачи без событий значит соврать пользователю.
 */
export async function handleSummaryCommand(msg: Message): Promise<void> {
  const chatId = msg.chat.id;
  const messageId = msg.message_id;
  const userId = msg.from?.id ?? 0;

  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '👀').catch(() => {});
  await sendChatAction(BOT_TOKEN!, { chat_id: chatId, action: 'typing' }).catch(() => {});

  const profileId = await resolveProfileId(userId);
  if (!profileId) {
    await fail(chatId, messageId, '⚠️ Профиль не найден. Начните с /start.');
    return;
  }

  // Воркеры пользователя на всех досках: по ним и считаем «мои задачи».
  const { data: workers, error: workersError } = (await supabase
    .from('workers')
    .select('id, workspace_id, workspaces(name, task_prefix)')
    .eq('source_id', profileId)
    .eq('is_active', true)) as { data: WorkerRow[] | null; error: unknown };

  if (workersError || !workers) {
    console.error('[SummaryHandler] workers error:', workersError);
    await fail(chatId, messageId, '⚠️ Не удалось загрузить ваши доски. Попробуйте позже.');
    return;
  }

  if (workers.length === 0) {
    await fail(chatId, messageId, '⚠️ Вы не состоите ни на одной доске. Начните с /start.');
    return;
  }

  const now = new Date();
  const { start, end } = moscowDayBounds(now);
  const startIso = start.toISOString();
  const endIso = end.toISOString();

  const { data: eventRows, error: eventsError } = (await supabase
    .from('calendar_events')
    .select('title, start_at, end_at, is_all_day')
    .eq('profile_id', profileId)
    // Пересечение с сутками, а не «началось после / кончилось до»: фильтр
    // вида .or(start_at.gte…, end_at.lte…) из /api/calendar/data в сводку
    // тащил бы и события из будущего, и давно закончившиеся.
    .lt('start_at', endIso)
    .gt('end_at', startIso)
    .order('start_at', { ascending: true })) as { data: EventRow[] | null; error: unknown };

  if (eventsError || !eventRows) {
    console.error('[SummaryHandler] events error:', eventsError);
    await fail(chatId, messageId, '⚠️ Не удалось загрузить события календаря. Попробуйте позже.');
    return;
  }

  const workerIds = workers.map((w) => w.id);
  const workerIdSet = new Set(workerIds);
  const boards = new Map(
    workers.map((w) => [
      w.workspace_id,
      {
        name: w.workspaces?.name || 'Без названия',
        prefix: w.workspaces?.task_prefix || null,
      },
    ])
  );

  const idList = workerIds.join(',');
  const { data: taskRows, error: tasksError } = (await supabase
    .from('tasks')
    .select(
      'title, deadline, priority, workspace_id, task_number, assigned_to, created_by, reviewer_id'
    )
    .in('workspace_id', [...boards.keys()])
    .gte('deadline', startIso)
    .lt('deadline', endIso)
    .neq('column', 'done')
    .is('parent_task_id', null)
    .or(`assigned_to.in.(${idList}),created_by.in.(${idList}),reviewer_id.in.(${idList})`)
    .order('deadline', { ascending: true })) as { data: TaskRow[] | null; error: unknown };

  if (tasksError || !taskRows) {
    console.error('[SummaryHandler] tasks error:', tasksError);
    await fail(chatId, messageId, '⚠️ Не удалось загрузить задачи. Попробуйте позже.');
    return;
  }

  const todayKey = moscowDateKey(now.toISOString());
  const events: SummaryEventInput[] = eventRows.filter(
    (event) => !event.is_all_day || isAllDayOnDate(event, todayKey)
  );

  const assigned: SummaryTaskInput[] = [];
  const others: SummaryTaskInput[] = [];

  for (const task of taskRows) {
    const board = boards.get(task.workspace_id);
    const roles: string[] = [];
    const isAssignee = !!task.assigned_to && workerIdSet.has(task.assigned_to);
    if (isAssignee) roles.push('исполнитель');
    if (task.created_by && workerIdSet.has(task.created_by)) roles.push('постановщик');
    if (task.reviewer_id && workerIdSet.has(task.reviewer_id)) roles.push('ревьюер');

    const item: SummaryTaskInput = {
      title: task.title,
      deadline: task.deadline,
      priority: task.priority,
      fullId:
        task.task_number != null && board?.prefix ? `${board.prefix}-${task.task_number}` : null,
      boardId: task.workspace_id,
      boardName: board?.name ?? 'Без названия',
      roles,
    };

    // Задача, где я и исполнитель, и постановщик, показывается один раз — в
    // секции исполнителя: дубликат в сводке только мешает.
    if (isAssignee) assigned.push(item);
    else others.push(item);
  }

  await sendRichMessage(BOT_TOKEN!, {
    chat_id: chatId,
    rich_message: { html: formatSummary({ now, events, assigned, others }) },
  });
  await setMessageReaction(BOT_TOKEN!, chatId, messageId, '✅').catch(() => {});
}
