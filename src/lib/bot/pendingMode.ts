// src/lib/bot/pendingMode.ts — что бот ждёт от пользователя прямо сейчас.
//
// Метка живёт в bot_task_drafts: таблица уже хранит такой маркер
// (__PENDING_TASK__ / source='pending'), поэтому новая миграция не нужна.
//
// Ключевое свойство: ОДНОЖДУЩИЙ РЕЖИМ НА ЧАТ. Раньше маркер задачи жил сам по
// себе, и команда /event его не трогала — после /event текст события
// подхватывался как черновик задачи, и бот предлагал «Выберите доску».
// Теперь setPendingMode затирает оба маркера, а getPendingMode возвращает
// ровно один.

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

/** Что бот ждёт: текст/голос задачи или текст/голос события. */
export type PendingMode = 'task' | 'event';

export const PENDING_TASK_TITLE = '__PENDING_TASK__';
export const PENDING_EVENT_TITLE = '__PENDING_EVENT__';

const PENDING_TITLES = [PENDING_TASK_TITLE, PENDING_EVENT_TITLE];

/** Сколько живёт маркер. Совпадает с TTL черновиков (миграция 030). */
const PENDING_TTL_MS = 10 * 60 * 1000;

/**
 * Переводит чат в режим ожидания текста/голоса.
 *
 * Общий режим на чат: любой предыдущий маркер удаляется. Без этого /event и
 * /task дрались за одно и то же сообщение.
 */
export async function setPendingMode(
  chatId: number,
  userId: string,
  mode: PendingMode
): Promise<void> {
  await clearPendingMode(chatId);

  const title = mode === 'task' ? PENDING_TASK_TITLE : PENDING_EVENT_TITLE;
  const { error } = await supabase.from('bot_task_drafts').insert({
    chat_id: chatId,
    user_id: userId,
    title,
    description: null,
    source: 'pending',
    expires_at: new Date(Date.now() + PENDING_TTL_MS).toISOString(),
  });

  if (error) {
    console.error('[pendingMode] set failed:', error);
    throw new Error(`pending_mode_set_failed: ${error.message}`);
  }
}

/** Снимает ожидание с чата (обоих режимов). */
export async function clearPendingMode(chatId: number): Promise<void> {
  const { error } = await supabase
    .from('bot_task_drafts')
    .delete()
    .eq('chat_id', chatId)
    .in('title', PENDING_TITLES);

  if (error) {
    console.error('[pendingMode] clear failed:', error);
  }
}

/**
 * Какой режим активен в чате, если он вообще активен.
 *
 * Просроченный маркер считается отсутствующим: purge-крон ходит раз в 5 минут,
 * а ждать ещё 5 минут после истечения TTL нельзя.
 */
export async function getPendingMode(chatId: number): Promise<PendingMode | null> {
  const { data, error } = await supabase
    .from('bot_task_drafts')
    .select('title')
    .eq('chat_id', chatId)
    .in('title', PENDING_TITLES)
    // source='pending' отличает маркер ожидания от настоящего черновика
    // задачи: тот лежит в той же таблице.
    .eq('source', 'pending')
    .gt('expires_at', new Date().toISOString())
    .limit(1);

  if (error || !data || data.length === 0) return null;

  const title = (data[0] as { title?: string }).title;
  if (title === PENDING_TASK_TITLE) return 'task';
  if (title === PENDING_EVENT_TITLE) return 'event';
  return null;
}
