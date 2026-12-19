// lib/shared/taskMoveActor.ts
// Простановка актора перемещения в task_column_history.moved_by.
//
// КОНТЕКСТ: запись о перемещении создаёт триггер БД record_task_column_move —
// он пишет (task_id, from_column, to_column, task_version). Актора триггер
// узнать не может: инициатор живёт в приложении (человек из UI/Telegram или
// агент из MCP), в БД нет ни его JWT, ни сессии — все клиенты приложения
// ходят с service_role.
//
// РЕШЕНИЕ: пишет инициатор, отдельным UPDATE сразу после успешной смены
// колонки. Именно это и было задумано изначально: 001_init.sql:298 («moved_by
// заполняется Route Handler отдельным UPDATE после INSERT») и контракт
// docs/onitask_mcp_contract_.md §5.
//
// КЛЮЧ СТРОКИ: (task_id, task_version). Версия в истории — это версия задачи
// ПОСЛЕ перемещения: bump_task_version (BEFORE UPDATE) инкрементит версию
// до того, как сработает record_task_column_move, и инкремент всегда ровно
// +1. Инвариант «одна строка истории на одну версию задачи» держится, а
// миграция 182 вешает на него UNIQUE-индекс — значит UPDATE задевает ровно
// одну строку, и «Система» в ленте активности означает ровно «перемещение
// без актора», а не «актора потеряли».
//
// ОТКАЗ НЕ ЛОМАЕТ ПЕРЕМЕЩЕНИЕ: если UPDATE не прошёл (нет строки под эту
// версию, сеть, RLS) — колонка уже изменена, и бросать ошибку в ответ
// бессмысленно. Пишем предупреждение в лог и идём дальше: строка без
// moved_by читается как «Система».

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../types/supabase';

export interface MoveActorStamp {
  /** Задача, чью колонку переместили. */
  taskId: string | null | undefined;
  /** Версия задачи ПОСЛЕ перемещения — ключ строки истории. */
  taskVersion: number | null | undefined;
  /** worker.id актора перемещения (человек или агент). */
  actorWorkerId: string | null | undefined;
  /** Откуда вызов — только для лога. */
  source?: string;
}

/**
 * Проставляет moved_by в строку истории перемещения.
 *
 * Возвращает true, если актор проставлен. Ошибка не пробрасывается:
 * перемещение уже состоялось (см. шапку файла).
 */
export async function stampTaskMoveActor(
  supabase: SupabaseClient<Database>,
  args: MoveActorStamp,
): Promise<boolean> {
  const { taskId, taskVersion, actorWorkerId, source } = args;

  if (!taskId || typeof taskVersion !== 'number' || !actorWorkerId) {
    return false;
  }

  try {
    const { data, error } = await supabase
      .from('task_column_history')
      .update({ moved_by: actorWorkerId })
      .eq('task_id', taskId)
      .eq('task_version', taskVersion)
      .is('moved_by', null)
      .select('id');

    if (error) {
      console.warn(
        `[move-actor] не удалось проставить актора перемещения (${source ?? 'unknown'}):`,
        error.message,
      );
      return false;
    }

    if (!data || data.length === 0) {
      // Строки под эту версию нет (перемещение не создало записи истории —
      // колонка не менялась, или версия не та). Перемещение состоялось, но
      // осталось без актора: это не ошибка выкатки, но и не успех — молчать
      // об этом нельзя, иначе «Система» в ленте будет неотличима от сбоя.
      console.warn(
        `[move-actor] строка истории не найдена (${source ?? 'unknown'}): task=${taskId} version=${taskVersion}`,
      );
      return false;
    }
  } catch (err) {
    // Исключение (обрыв сети, неожиданный ответ клиента) — та же история:
    // колонка уже изменена, ронять из-за этого перемещение нельзя.
    console.warn(
      `[move-actor] исключение при простановке актора перемещения (${source ?? 'unknown'}):`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }

  return true;
}
