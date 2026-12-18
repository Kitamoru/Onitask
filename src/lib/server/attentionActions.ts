/**
 * Правила действий над пунктами очереди «Требует внимания» (ONIT-106, ONIT-107).
 *
 * Чистый модуль без БД: роут только читает строки и передаёт их сюда, поэтому
 * правила проверяются unit-тестами в node-env.
 */

/** Строка состояния пункта (attention_item_state). */
export interface AttentionActionStateRow {
  workspace_id: string;
  item_kind: string;
  item_ref: string;
  processed_at: string | null;
}

/** Строка вьюхи overloaded_workers. */
export interface AttentionActionOverloadRow {
  id: string;
  workspace_id: string;
}

/** Воркер-получатель переназначения (workers). */
export interface ReassignTargetRow {
  id: string;
  workspace_id: string;
  type: string | null;
  is_active: boolean;
}

export type ReassignTargetError =
  | 'target_not_found'
  | 'target_inactive'
  | 'target_other_workspace'
  | 'target_not_human'
  | 'target_is_source';

/**
 * Кому можно передать задачи перегруженного участника.
 *
 * Только активный человек того же воркспейса: агентам переназначать нельзя —
 * нагрузка считается по людям, а задача, отданная агенту, уходит в
 * dispatch_outbox и перестаёт быть работой участника.
 */
export function validateReassignTarget(
  target: ReassignTargetRow | null | undefined,
  sourceWorkerId: string,
  workspaceId: string,
): { ok: true } | { ok: false; error: ReassignTargetError } {
  if (!target) return { ok: false, error: 'target_not_found' };
  if (target.workspace_id !== workspaceId) return { ok: false, error: 'target_other_workspace' };
  if (!target.is_active) return { ok: false, error: 'target_inactive' };
  if (target.type !== 'human') return { ok: false, error: 'target_not_human' };
  if (target.id === sourceWorkerId) return { ok: false, error: 'target_is_source' };
  return { ok: true };
}

/**
 * Отметки «обработано» у вида overload, которые пора снять.
 *
 * Пункт перегрузки закрывается навсегда (processed_at), но требование — «не
 * появляется снова, пока перегрузка не возникнет заново». Значит отметку нужно
 * убрать, как только участник перестал быть перегруженным, иначе при новой
 * перегрузке пункт не покажется никогда.
 *
 * Возвращает пары (workspace_id, item_ref) для удаления: обработанные строки
 * вида overload, чей участник сейчас не в overloaded_workers.
 */
export function staleOverloadStateRefs(
  stateRows: AttentionActionStateRow[],
  overloadRows: AttentionActionOverloadRow[],
): Array<{ workspace_id: string; item_ref: string }> {
  const overloaded = new Set(overloadRows.map((row) => `${row.workspace_id}:${row.id}`));
  const seen = new Set<string>();
  const stale: Array<{ workspace_id: string; item_ref: string }> = [];

  for (const row of stateRows) {
    if (row.item_kind !== 'overload' || !row.processed_at) continue;
    const key = `${row.workspace_id}:${row.item_ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!overloaded.has(key)) {
      stale.push({ workspace_id: row.workspace_id, item_ref: row.item_ref });
    }
  }


  return stale;
}

/** Минимальный клиент для удаления строк состояния (service_role). */
export interface AttentionStateDeleter {
  from(table: string): {
    delete(): {
      eq(column: string, value: string): {
        eq(column: string, value: string): {
          eq(column: string, value: string): Promise<{ error: unknown }>;
        };
      };
    };
  };
}

/**
 * Максимум отметок, снимаемых за один проход очистки.
 *
 * Очистка выполняется на каждом чтении очереди, поэтому число DELETE'ов должно
 * быть ограничено: иначе «читающий» эндпоинт сам становится источником записи
 * (план нагрузки, шаг 6). Остаток отметок будет снят на следующем чтении.
 */
const MAX_STALE_DELETES_PER_PASS = 20;

/**
 * Удаляет отметки «обработано» у участников, которые больше не перегружены.
 *
 * Вызывается при чтении очереди: только здесь видно, что перегрузка спала.
 * Ошибка не должна ломать выдачу — вызывающий код логирует её и отдаёт очередь
 * как есть (пункт останется скрытым до следующей успешной очистки).
 *
 * Возвращает число удалённых строк.
 */
export async function cleanupStaleOverloadState(
  client: AttentionStateDeleter,
  stateRows: AttentionActionStateRow[],
  overloadRows: AttentionActionOverloadRow[],
): Promise<number> {
  const stale = staleOverloadStateRefs(stateRows, overloadRows).slice(0, MAX_STALE_DELETES_PER_PASS);
  let deleted = 0;
  for (const row of stale) {
    const { error } = await client
      .from('attention_item_state')
      .delete()
      .eq('workspace_id', row.workspace_id)
      .eq('item_kind', 'overload')
      .eq('item_ref', row.item_ref);
    if (error) {
      // Ошибка не прерывает цикл: остальные отметки тоже должны быть сняты,
      // иначе они «залипают» и повторяются на каждом следующем чтении очереди.
      console.error('[attention] cleanupStaleOverloadState: delete failed', {
        workspace_id: row.workspace_id,
        item_ref: row.item_ref,
        error,
      });
      continue;
    }
    deleted += 1;
  }
  return deleted;
}
