// lib/shared/taskCascade.ts
// Каскадное удаление задачи — ОДИН модуль на оба пути: UI (DELETE /api/tasks/[id])
// и агентский delete_task.
//
// Зачем общий. Удаление — это не только строка tasks. Вручную чистятся
// task_relations, task_column_history и assignment_history, а бинарники вложений
// в бакете не каскадят вообще: строки task_attachments уходят по ON DELETE
// CASCADE, объекты остаются сиротами до ночного gc_orphan_task_attachments.
// Две копии этой логики разойдутся обязательно — в UI-роуте уже ловили и
// сирот в бакете, и 42703 на несуществующей колонке bot_task_drafts.
//
// Про аудит: agent_events.task_id → tasks.id ON DELETE CASCADE, поэтому удаление
// задачи уносит и все её события. Агентский delete_task пишет событие с
// task_id = null (см. lib/domain/agent/deleteTask.ts) — иначе запись об удалении
// исчезла бы вместе с задачей.
//
// Про broadcast: здесь его нет намеренно. UI-роут шлёт 'task_changed' в канал
// flowboard-metrics для инвалидации кэша метрик; агентские инструменты так не
// делают ни в одной мутации (create_task, move_task и т.д.), поэтому агентский
// путь не должен вводить новое поведение.

// Тип построителя запросов намеренно свободный: модуль работает и с
// типизированным клиентом UI, и с нетипизированным агентским.
type AnyQueryBuilder = any;

/**
 * Минимальная структурная форма клиента. И createServerClient (UI, типизирован
 * Database), и getSupabaseClient (агент, без generic) — service_role-клиенты
 * Supabase, поэтому параметр типизирован структурно, а не конкретным классом.
 */
export interface CascadeClient {
  from(table: string): AnyQueryBuilder;
  storage: {
    from(bucket: string): { remove(paths: string[]): Promise<unknown> };
  };
}

export const TASK_ATTACHMENT_BUCKET = 'task-attachments';

export interface TaskCascadeResult {
  /** Подзадачи, унесённые вместе с родителем (parent_task_id ON DELETE CASCADE). */
  subtaskIds: string[];
  /** Связи задачи (from/to), удалённые явно. */
  relationIds: string[];
  /** Пути объектов в бакете, удалённые явно. */
  attachmentPaths: string[];
  /** Сообщение об ошибке финального DELETE tasks; null — успех. */
  error: string | null;
}

/**
 * Удаляет задачу со всем, что не уходит каскадом само.
 *
 * Порядок важен: id подзадач и пути вложений собираются ДО удаления строки
 * задачи — после DELETE их уже не прочитать.
 *
 * Чистка бакета best-effort (как в UI-роуте): сбой не отменяет удаление строки,
 * сироту подберёт ночной gc_orphan_task_attachments.
 */
export async function deleteTaskCascade(
  supabase: CascadeClient,
  taskId: string,
): Promise<TaskCascadeResult> {
  // --- Подзадачи: нужны для вложений и для отчёта ---------------------------
  const { data: subtaskRows } = await supabase
    .from('tasks')
    .select('id')
    .eq('parent_task_id', taskId);
  const subtaskIds: string[] = (subtaskRows ?? []).map(
    (row: { id: string }) => row.id,
  );

  // --- Связи: FK ON DELETE CASCADE унёс бы их молча, но id нужны для отчёта --
  const { data: relationRows } = await supabase
    .from('task_relations')
    .select('id')
    .or(`from_task_id.eq.${taskId},to_task_id.eq.${taskId}`);
  const relationIds: string[] = (relationRows ?? []).map(
    (row: { id: string }) => row.id,
  );

  await supabase
    .from('task_relations')
    .delete()
    .or(`from_task_id.eq.${taskId},to_task_id.eq.${taskId}`);
  await supabase.from('task_column_history').delete().eq('task_id', taskId);
  await supabase.from('assignment_history').delete().eq('task_id', taskId);

  // bot_task_drafts здесь НЕ чистим: колонки task_id у таблицы нет (миграция
  // 030), черновик живёт по chat_id и умирает по TTL.

  // --- Вложения: строки каскадят, объекты в бакете — нет ----------------------
  const attachmentPaths: string[] = [];
  try {
    const { data: ownAttachments } = await supabase
      .from('task_attachments')
      .select('storage_path')
      .eq('task_id', taskId);
    for (const row of ownAttachments ?? []) {
      if (row.storage_path) attachmentPaths.push(row.storage_path as string);
    }

    if (subtaskIds.length > 0) {
      const { data: subtaskAttachments } = await supabase
        .from('task_attachments')
        .select('storage_path')
        .in('task_id', subtaskIds);
      for (const row of subtaskAttachments ?? []) {
        if (row.storage_path) attachmentPaths.push(row.storage_path as string);
      }
    }

    if (attachmentPaths.length > 0) {
      await supabase.storage.from(TASK_ATTACHMENT_BUCKET).remove(attachmentPaths);
    }
  } catch (storageErr) {
    console.error('task cascade: attachment storage cleanup error:', storageErr);
  }

  // --- Сама задача -----------------------------------------------------------
  const { error: deleteError } = await supabase
    .from('tasks')
    .delete()
    .eq('id', taskId);

  return {
    subtaskIds,
    relationIds,
    attachmentPaths,
    error: deleteError ? String(deleteError.message ?? deleteError) : null,
  };
}
