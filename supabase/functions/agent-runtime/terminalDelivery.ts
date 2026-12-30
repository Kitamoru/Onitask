// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/terminalDelivery.ts
// Устойчивая терминальная доставка hosted-runtime (210).
//
// Зачем отдельный модуль: index.ts импортирует esm.sh и не поднимается в
// vitest. Здесь только тип клиента (`import type`) и вызов
// cleanupUnsubmittedRuntimeAttachments — модуль можно тестировать с подставным
// клиентом на реальных сценариях отказа ops_terminal (version_conflict /
// stale_claim / claim_closed / сетевой сбой).
//
// Раньше при отказе ops_terminal runtime просто помечал agent_runs failed и
// выходил: execution оставался open до истечения lease (~20 минут), задача
// ждала reaper, а вложения упавшего прогона оставались сиротами (ONIT-124).
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cleanupUnsubmittedRuntimeAttachments } from './persistAttachments.ts';

export interface VersionConflictRecovery {
  ok: boolean;
  /** Новая версия задачи, с которой можно повторить ops_terminal. */
  version?: number;
  /** Актуальная версия в БД на момент перечитывания (для диагностики). */
  actualVersion?: number | null;
  /** Причина, по которой retry не разрешён. */
  reason?: string;
}

/**
 * Перечитывает задачу после version_conflict и разрешает ОДИН retry
 * ops_terminal только если fencing цел и человек не менял состояние:
 *   - задача всё ещё in_progress;
 *   - active_claim_id указывает на наш execution;
 *   - assigned_to не изменился с момента снимка после lease;
 *   - версия действительно изменилась (иначе retry бессмысленен).
 *
 * ops_terminal не перезаписывает title/description/priority/deadline/tags —
 * поэтому правка этих полей человеком не разрушается retry-ем. Перемещение
 * задачи закрывает execution через trg_tasks_human_override_claim (claim_lost),
 * переназначение меняет assigned_to (assignee_changed).
 */
export async function recoverVersionConflict(
  supabase: SupabaseClient,
  opts: {
    taskId: string;
    executionId: string;
    expectedVersion: number;
    snapshotAssignedTo: string | null;
  },
): Promise<VersionConflictRecovery> {
  const { data, error } = await supabase
    .from('tasks')
    .select('version, "column", active_claim_id, assigned_to')
    .eq('id', opts.taskId)
    .maybeSingle();

  if (error || !data) {
    return {
      ok: false,
      actualVersion: null,
      reason: error ? `lookup_error: ${error.message}` : 'task_missing',
    };
  }

  const row = data as {
    version?: number | null;
    column?: string | null;
    active_claim_id?: string | null;
    assigned_to?: string | null;
  };
  const actualVersion = typeof row.version === 'number' ? row.version : null;

  if (row.column !== 'in_progress') {
    return { ok: false, actualVersion, reason: 'column_changed' };
  }
  if (row.active_claim_id !== opts.executionId) {
    return { ok: false, actualVersion, reason: 'claim_lost' };
  }
  if ((row.assigned_to ?? null) !== (opts.snapshotAssignedTo ?? null)) {
    return { ok: false, actualVersion, reason: 'assignee_changed' };
  }
  if (actualVersion === null || actualVersion === opts.expectedVersion) {
    return { ok: false, actualVersion, reason: 'version_unchanged' };
  }

  return { ok: true, version: actualVersion, actualVersion };
}

export interface TerminalRejectionResult {
  /** ops_nack('other') принят (execution закрыт, задача requeue/escalate). */
  nacked: boolean;
  /** Статус execution на момент проверки (cancelled = остановлен человеком). */
  executionStatus: string | null;
  /** Вложения прогона удалены как непринятые. */
  cleaned: boolean;
  removed: number;
  storageFailed: number;
  cleanupError?: string;
  /** terminal_outcome исполнения после проверки (null = не принят). */
  executionTerminalOutcome: string | null;
}

/**
 * Обрабатывает детерминированный отказ ops_terminal.
 *
 * - version_conflict после исчерпания retry: ops_nack('other') — закрывает
 *   execution и возвращает задачу в очередь (или эскалирует по max_attempts)
 *   вместо 20-минутного простоя до reaper.
 * - stale_claim / execution_not_found / claim_closed: nack не вызываем
 *   (execution уже не open), только проверяем terminal_outcome.
 * - Очистка runtime-вложений выполняется ТОЛЬКО при доказанном непринятии:
 *   успешный nack или terminal_outcome IS NULL. Если execution закрыт другим
 *   терминалом с outcome — файлы не трогаем.
 */
export async function handleTerminalRejection(
  supabase: SupabaseClient,
  opts: {
    workspaceId: string;
    taskId: string;
    executionId: string;
    runtimeId: string;
    receipt: string;
    code: string;
    expectedVersion: number;
    actualVersion: number | null;
    retried: boolean;
    detail?: string;
  },
): Promise<TerminalRejectionResult> {
  let nacked = false;
  let notAccepted = false;

  if (opts.code === 'version_conflict') {
    const detail = (
      opts.detail ??
      `terminal_version_conflict: expected=${opts.expectedVersion} actual=${String(opts.actualVersion)}`
    ).slice(0, 500);
    const { data, error } = await supabase.rpc('ops_nack', {
      p_execution_id: opts.executionId,
      p_runtime_id: opts.runtimeId,
      p_receipt: opts.receipt,
      p_reason: 'other',
      p_detail: detail,
    });
    const nackCode =
      ((data as { error?: { code?: string } } | null)?.error?.code) ?? null;
    nacked = !error && !nackCode;
    if (nacked) notAccepted = true;
  }

  let executionTerminalOutcome: string | null = null;
  let executionStatus: string | null = null;
  if (!notAccepted) {
    const { data: execData, error: execError } = await supabase
      .from('task_executions')
      .select('status, terminal_outcome')
      .eq('id', opts.executionId)
      .maybeSingle();
    if (!execError && execData) {
      const execRow = execData as { status?: string | null; terminal_outcome?: string | null };
      const execStatus = execRow.status ?? null;
      executionStatus = execStatus;
      executionTerminalOutcome = execRow.terminal_outcome ?? null;
      // Если execution всё ещё open (например, ops_terminal отверг из-за
      // несовпадения claim pointer), закрываем его nack-ом, чтобы задача
      // вернулась в очередь сразу, а не через 20-минутный reaper.
      if (executionTerminalOutcome === null && execStatus === 'open') {
        const detail = `terminal_rejected: ${opts.code}`.slice(0, 500);
        const { data: nackData, error: nackError } = await supabase.rpc('ops_nack', {
          p_execution_id: opts.executionId,
          p_runtime_id: opts.runtimeId,
          p_receipt: opts.receipt,
          p_reason: 'other',
          p_detail: detail,
        });
        const nackCode =
          ((nackData as { error?: { code?: string } } | null)?.error?.code) ?? null;
        if (!nackError && !nackCode) nacked = true;
      }
      // Отмена человеком — результат не принят терминалом, но runtime-вложения
      // прогона СОХРАНЯЕМ (частичные артефакты остановленной задачи полезны).
      if (executionTerminalOutcome === null && executionStatus !== 'cancelled') {
        notAccepted = true;
      }
    }
  }

  let cleaned = false;
  let removed = 0;
  let storageFailed = 0;
  let cleanupError: string | undefined;
  if (notAccepted) {
    const cleanup = await cleanupUnsubmittedRuntimeAttachments(supabase, {
      workspaceId: opts.workspaceId,
      taskId: opts.taskId,
      executionId: opts.executionId,
      keepIds: [],
      keepFilenames: [],
    });
    removed = cleanup.removed ?? 0;
    storageFailed = cleanup.storageFailed ?? 0;
    cleanupError = cleanup.error;
    cleaned = !cleanupError;
  }

  return {
    nacked,
    executionStatus,
    cleaned,
    removed,
    storageFailed,
    ...(cleanupError ? { cleanupError } : {}),
    executionTerminalOutcome,
  };
}

/**
 * Очистка вложений осиротевшего прогона (handleDueRun): вызывается только
 * после успешного ops_nack — значит execution точно не принял результат.
 */
export async function cleanupOrphanedRunAttachments(
  supabase: SupabaseClient,
  opts: { workspaceId: string; taskId: string; executionId: string },
): Promise<{ cleaned: boolean; removed: number; storageFailed: number; error?: string }> {
  const cleanup = await cleanupUnsubmittedRuntimeAttachments(supabase, {
    workspaceId: opts.workspaceId,
    taskId: opts.taskId,
    executionId: opts.executionId,
    keepIds: [],
    keepFilenames: [],
  });
  return {
    cleaned: !cleanup.error,
    removed: cleanup.removed ?? 0,
    storageFailed: cleanup.storageFailed ?? 0,
    ...(cleanup.error ? { error: cleanup.error } : {}),
  };
}
