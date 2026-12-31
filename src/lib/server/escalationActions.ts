// src/lib/server/escalationActions.ts — общий путь действий контрольной точки
// и передачи задачи человеку (TWA-роуты + Telegram-бот).

import {
  getActiveWorkerInWorkspace,
  isWorkspaceMember,
} from '../../../lib/api-auth';
import {
  broadcastTaskChanged,
  cleanupFailedAttentionState,
  type ServerActionResult,
} from './escalationAnswer';

export type CheckpointDecisionAction = 'continue' | 'accept' | 'return' | 'stop';

const CHECKPOINT_ACTIONS = new Set<string>(['continue', 'accept', 'return', 'stop']);
const MAX_COMMENT_LENGTH = 2000;

const CHECKPOINT_ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  forbidden: 403,
  task_not_found: 404,
  task_done: 409,
  task_already_claimed: 409,
  agent_not_assigned: 409,
  checkpoint_not_found: 409,
};

const CHECKPOINT_ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Проверьте параметры действия',
  forbidden: 'Нет доступа к рабочей области',
  task_not_found: 'Задача не найдена',
  task_done: 'Завершённую задачу нельзя изменить',
  task_already_claimed: 'Задача уже выполняется',
  agent_not_assigned: 'Задача не назначена активному AI-агенту',
  checkpoint_not_found: 'Контрольная точка не найдена или уже закрыта',
};

const HANDOFF_ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  forbidden: 403,
  task_not_found: 404,
  target_not_found: 404,
  task_done: 409,
  task_already_claimed: 409,
};

const HANDOFF_ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Не удалось передать задачу',
  forbidden: 'Нет доступа к рабочей области',
  task_not_found: 'Задача не найдена',
  target_not_found: 'Участник не найден',
  task_done: 'Завершённую задачу нельзя передать',
  task_already_claimed: 'Сначала остановите выполнение задачи',
};

export async function applyCheckpointDecision(params: {
  supabase: any;
  profileId: string;
  taskId: string;
  action: string;
  comment?: string | null;
}): Promise<ServerActionResult> {
  const { supabase, profileId, taskId } = params;
  const action = typeof params.action === 'string' ? params.action.trim() : '';
  if (!CHECKPOINT_ACTIONS.has(action)) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Неизвестное действие контрольной точки' };
  }
  const commentRaw = typeof params.comment === 'string' ? params.comment.trim() : '';
  if (commentRaw.length > MAX_COMMENT_LENGTH) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Комментарий не должен превышать 2000 символов' };
  }
  if (action === 'return' && commentRaw.length === 0) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Для возврата нужен комментарий' };
  }

  const { data: task, error: taskError } = await supabase
    .from('tasks')
    .select('workspace_id')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('[escalationActions] checkpoint task query error', taskError);
    return { ok: false, status: 500, code: 'database_error', message: taskError.message };
  }
  if (!task || !(await isWorkspaceMember(profileId, task.workspace_id))) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }
  const actor = await getActiveWorkerInWorkspace(profileId, task.workspace_id);
  if (!actor) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Нет доступа к рабочей области' };
  }

  const { data, error } = await supabase.rpc('operator_checkpoint_decision', {
    p_workspace_id: task.workspace_id,
    p_task_id: taskId,
    p_actor_worker_id: actor.id,
    p_action: action,
    p_comment: commentRaw || null,
  });
  const result = data as Record<string, unknown> | null;
  const code =
    result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string }).code
      : undefined;
  if (error || code) {
    const message = code
      ? CHECKPOINT_ERROR_MESSAGES[code] ?? 'Не удалось выполнить действие контрольной точки'
      : 'Не удалось выполнить действие контрольной точки';
    return {
      ok: false,
      status: code ? CHECKPOINT_ERROR_STATUS[code] ?? 409 : 500,
      code: code ?? 'rpc_error',
      message,
    };
  }
  if (!result?.success) {
    return { ok: false, status: 500, code: 'rpc_error', message: 'Не удалось выполнить действие контрольной точки' };
  }

  await cleanupFailedAttentionState(supabase, task.workspace_id, taskId, actor.id);
  await broadcastTaskChanged(supabase, {
    workspace_id: task.workspace_id,
    task_id: taskId,
    checkpoint_action: action,
  });

  return { ok: true, data: result };
}

export async function handoffEscalation(params: {
  supabase: any;
  profileId: string;
  taskId: string;
  targetWorkerId: string | null | undefined;
}): Promise<ServerActionResult> {
  const { supabase, profileId, taskId } = params;
  const targetWorkerId = typeof params.targetWorkerId === 'string' ? params.targetWorkerId : '';
  if (!targetWorkerId) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Не выбран исполнитель' };
  }

  const { data: task, error: taskError } = await supabase
    .from('tasks')
    .select('workspace_id')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('[escalationActions] handoff task query error', taskError);
    return { ok: false, status: 500, code: 'database_error', message: taskError.message };
  }
  if (!task || !(await isWorkspaceMember(profileId, task.workspace_id))) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }
  const actor = await getActiveWorkerInWorkspace(profileId, task.workspace_id);
  if (!actor) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Нет доступа к рабочей области' };
  }

  const { data, error } = await supabase.rpc('operator_handoff_to_human', {
    p_workspace_id: task.workspace_id,
    p_task_id: taskId,
    p_actor_worker_id: actor.id,
    p_target_worker_id: targetWorkerId,
  });
  const result = data as Record<string, unknown> | null;
  const code =
    result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string }).code
      : undefined;
  if (error || code) {
    const message = code
      ? HANDOFF_ERROR_MESSAGES[code] ?? 'Не удалось передать задачу'
      : 'Не удалось передать задачу';
    return {
      ok: false,
      status: code ? HANDOFF_ERROR_STATUS[code] ?? 409 : 500,
      code: code ?? 'rpc_error',
      message,
    };
  }
  if (!result?.success) {
    return { ok: false, status: 500, code: 'rpc_error', message: 'Не удалось передать задачу' };
  }

  await broadcastTaskChanged(supabase, {
    workspace_id: task.workspace_id,
    task_id: taskId,
    escalation_handed_off: true,
  });
  return { ok: true, data: result };
}
