// src/lib/server/escalationAnswer.ts — общий путь ответа/повтора эскалации.
//
// Используется:
//   • POST /api/tasks/[id]/escalations/retry (TWA-очередь, retryEscalation)
//   • POST /api/attention/queue/action (question + answer)
//   • Telegram-бот (ответ на decision/question)
//
// Для question (escalation_reason='insufficient_context') права усилены:
// активный human-воркер workspace И (owner/admin или создатель/ревьюер/
// исполнитель задачи). Для остальных эскалаций поведение прежнее — активный
// human-воркер workspace (чтобы не менять существующий retry-роут).

import {
  getActiveWorkerInWorkspace,
  isWorkspaceMember,
} from '../../../lib/api-auth';

export type ServerActionResult<T = Record<string, unknown>> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; message: string };

const MAX_ANSWER_LENGTH = 2000;

const ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  forbidden: 403,
  task_not_found: 404,
  task_done: 409,
  task_blocked: 409,
  task_already_claimed: 409,
  agent_not_assigned: 409,
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Не удалось запустить задачу повторно',
  forbidden: 'Нет доступа к рабочей области',
  task_not_found: 'Задача не найдена',
  task_done: 'Завершённую задачу нельзя запустить повторно',
  task_blocked: 'Сначала снимите блокировку задачи',
  task_already_claimed: 'Задача уже выполняется',
  agent_not_assigned: 'Задача не назначена активному AI-агенту',
};

export function actionErrorMessage(
  code: string | undefined,
  fallback: string,
  override?: Record<string, string>,
): string {
  if (!code) return fallback;
  return override?.[code] ?? ERROR_MESSAGES[code] ?? fallback;
}

export async function broadcastTaskChanged(
  supabase: any,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await supabase.channel('flowboard-metrics').httpSend('task_changed', payload);
  } catch {
    // Best-effort: решение уже зафиксировано в БД.
  }
}

/**
 * Помечает старые failed-прогоны задачи обработанными, чтобы после ответа
 * на эскалацию они не всплывали в «Требует внимания» снова.
 */
export async function cleanupFailedAttentionState(
  supabase: any,
  workspaceId: string,
  taskId: string,
  actorWorkerId: string,
): Promise<void> {
  try {
    const nowIso = new Date().toISOString();
    const { data: failedRunRows } = await supabase
      .from('agent_runs')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('task_id', taskId)
      .eq('status', 'failed');
    const failedRunIds = ((failedRunRows ?? []) as Array<{ id: string }>).map((run) => run.id);
    if (failedRunIds.length > 0) {
      const { error: stateError } = await supabase.from('attention_item_state').upsert(
        failedRunIds.map((runId) => ({
          workspace_id: workspaceId,
          item_kind: 'failed',
          item_ref: runId,
          processed_at: nowIso,
          processed_by: actorWorkerId,
          updated_at: nowIso,
        })),
        { onConflict: 'workspace_id,item_kind,item_ref' },
      );
      if (stateError) console.error('[escalationAnswer] failed attention state upsert error', stateError);
    }
  } catch (cleanupError) {
    console.error('[escalationAnswer] failed attention state cleanup error', cleanupError);
  }
}

export async function answerEscalation(params: {
  supabase: any;
  profileId: string;
  workspaceId: string;
  taskId: string;
  answer: string | null;
}): Promise<ServerActionResult> {
  const { supabase, profileId, workspaceId, taskId } = params;

  const { data: task, error: taskError } = await supabase
    .from('tasks')
    .select('id, workspace_id, column, created_by, reviewer_id, assigned_to, escalation_reason')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('[escalationAnswer] task query error', taskError);
    return { ok: false, status: 500, code: 'database_error', message: 'Не удалось запустить задачу повторно' };
  }
  if (!task || task.workspace_id !== workspaceId) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }
  if (!(await isWorkspaceMember(profileId, workspaceId))) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Нет доступа к рабочей области' };
  }

  // Вопрос агента: строгая проверка участия в задаче (как в ONIT-108 §5.2).
  // Проверяем в общем хелпере, чтобы UI-путь через retry-роут не обходил
  // проверку action-роута.
  if (task.escalation_reason === 'insufficient_context') {
    const related =
      actor.role === 'owner' ||
      actor.role === 'admin' ||
      actor.id === task.created_by ||
      actor.id === task.reviewer_id ||
      actor.id === task.assigned_to;
    if (!related) {
      return { ok: false, status: 403, code: 'forbidden', message: 'Нет доступа к этой задаче' };
    }
  }

  let answer: string | null = typeof params.answer === 'string' ? params.answer.trim() : null;
  if (answer === '') answer = null;
  if (answer && answer.length > MAX_ANSWER_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_request',
      message: 'Ответ не должен превышать 2000 символов',
    };
  }

  const { data, error } = await supabase.rpc('operator_retry_escalation', {
    p_workspace_id: workspaceId,
    p_task_id: taskId,
    p_actor_worker_id: actor.id,
    p_answer: answer,
  });

  const result = (data ?? null) as Record<string, unknown> | null;
  const code =
    result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string }).code
      : undefined;
  if (error || code) {
    const message = code
      ? ERROR_MESSAGES[code] ?? 'Не удалось запустить задачу повторно'
      : 'Не удалось запустить задачу повторно';
    return {
      ok: false,
      status: code ? ERROR_STATUS[code] ?? 409 : 500,
      code: code ?? 'rpc_error',
      message,
    };
  }
  if (!result?.success) {
    return { ok: false, status: 500, code: 'rpc_error', message: 'Не удалось запустить задачу повторно' };
  }

  await cleanupFailedAttentionState(supabase, workspaceId, taskId, actor.id);
  await broadcastTaskChanged(supabase, {
    workspace_id: workspaceId,
    task_id: taskId,
    escalation_retried: true,
  });

  return { ok: true, data: result };
}
