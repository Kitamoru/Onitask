// src/lib/server/attentionActionHandlers.ts — общие действия по failed/stopped
// пунктам «Требует внимания» (TWA action-роут + Telegram-бот).

import {
  getActiveWorkerInWorkspace,
  getTaskWritePermission,
} from '../../../lib/api-auth';
import { TASK_FORBIDDEN_EDIT } from '@/lib/taskPermissions';
import {
  broadcastTaskChanged,
  type ServerActionResult,
} from './escalationAnswer';

function dbError(): ServerActionResult {
  return { ok: false, status: 500, code: 'database_error', message: 'Не удалось выполнить действие' };
}

/**
 * ONIT-110: снять задачу с агента, который не справился.
 * Права — getTaskWritePermission; pending-доставка отменяется, чтобы агент не
 * забрал снятую задачу; failed-пункт помечается processed.
 */
export async function releaseFailedTask(params: {
  supabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<ServerActionResult> {
  const { supabase, profileId, workspaceId, refId } = params;

  const { data: runRow, error: runError } = await supabase
    .from('agent_runs')
    .select('id, task_id, workspace_id, status')
    .eq('id', refId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (runError) {
    console.error('attention/queue/action: agent_runs query error', runError);
    return dbError();
  }
  if (!runRow) {
    return { ok: false, status: 409, code: 'item_not_current', message: 'Пункт уже обработан' };
  }
  const taskId = runRow.task_id as string | null;
  if (!taskId) {
    return { ok: false, status: 409, code: 'nothing_to_release', message: 'Нечего снимать' };
  }

  const { data: taskRow, error: taskError } = await supabase
    .from('tasks')
    .select('id, workspace_id, column, created_by, assigned_to, version')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('attention/queue/action: release task query error', taskError);
    return dbError();
  }
  if (!taskRow || taskRow.workspace_id !== workspaceId) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }

  const permission = await getTaskWritePermission(profileId, {
    workspace_id: workspaceId,
    created_by: (taskRow.created_by as string | null) ?? null,
    assigned_to: (taskRow.assigned_to as string | null) ?? null,
    column: taskRow.column as string,
  });
  if (!permission) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }
  if (!permission.canEdit) {
    return { ok: false, status: 403, code: TASK_FORBIDDEN_EDIT, message: TASK_FORBIDDEN_EDIT };
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }

  const { error: outboxError } = await supabase
    .from('dispatch_outbox')
    .update({ status: 'failed', error: 'Задача снята с агента' })
    .eq('task_id', taskId)
    .eq('status', 'pending');
  if (outboxError) {
    console.error('attention/queue/action: dispatch_outbox cancel error', outboxError);
    return dbError();
  }

  const currentVersion = (taskRow.version as number | null) ?? 0;
  const { data: updatedRow, error: updateError } = await supabase
    .from('tasks')
    .update({
      assigned_to: null,
      handoff_to: null,
      needs_human: false,
      version: currentVersion + 1,
    })
    .eq('id', taskId)
    .eq('version', currentVersion)
    .select('id')
    .maybeSingle();
  if (updateError) {
    console.error('attention/queue/action: release task update error', updateError);
    return dbError();
  }
  if (!updatedRow) {
    return { ok: false, status: 409, code: 'conflict', message: 'Задача изменилась — обновите очередь' };
  }

  const nowIso = new Date().toISOString();
  const { error: stateError } = await supabase.from('attention_item_state').upsert(
    {
      workspace_id: workspaceId,
      item_kind: 'failed',
      item_ref: refId,
      processed_at: nowIso,
      processed_by: actor.id,
      updated_at: nowIso,
    },
    { onConflict: 'workspace_id,item_kind,item_ref' },
  );
  if (stateError) {
    console.error('attention/queue/action: release state upsert error', stateError);
    return dbError();
  }

  await broadcastTaskChanged(supabase, {
    workspace_id: workspaceId,
    task_id: taskId,
    source: 'attention_release_task',
  });
  return {
    ok: true,
    data: { kind: 'failed', action: 'release_task', ref_id: refId, task_id: taskId },
  };
}

interface StoppedTaskRow {
  id: string;
  workspace_id: string;
  column: string;
  created_by: string | null;
  assigned_to: string | null;
  version: number | null;
  metadata: Record<string, unknown> | null;
  active_claim_id: string | null;
}

async function resolveStoppedTask(params: {
  supabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<
  | { ok: true; task: StoppedTaskRow; actor: { id: string } }
  | { ok: false; result: ServerActionResult }
> {
  const { supabase, profileId, workspaceId, refId } = params;

  const { data: executionRow, error: executionError } = await supabase
    .from('task_executions')
    .select('id, task_id, workspace_id')
    .eq('id', refId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (executionError) {
    console.error('attention/queue/action: stopped execution query error', executionError);
    return { ok: false, result: dbError() };
  }
  const taskId = (executionRow?.task_id as string | undefined) ?? refId;

  const { data: taskRow, error: taskError } = await supabase
    .from('tasks')
    .select('id, workspace_id, column, created_by, assigned_to, version, metadata, active_claim_id')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('attention/queue/action: stopped task query error', taskError);
    return { ok: false, result: dbError() };
  }
  if (!taskRow || taskRow.workspace_id !== workspaceId) {
    return { ok: false, result: { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' } };
  }

  const metadata = (taskRow.metadata ?? {}) as Record<string, unknown>;
  if (
    metadata.dispatch_blocked !== true ||
    taskRow.column === 'done' ||
    taskRow.active_claim_id != null
  ) {
    return { ok: false, result: { ok: false, status: 409, code: 'item_not_current', message: 'Пункт уже обработан' } };
  }

  const permission = await getTaskWritePermission(profileId, {
    workspace_id: workspaceId,
    created_by: (taskRow.created_by as string | null) ?? null,
    assigned_to: (taskRow.assigned_to as string | null) ?? null,
    column: taskRow.column as string,
  });
  if (!permission) {
    return { ok: false, result: { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' } };
  }
  if (!permission.canEdit) {
    return { ok: false, result: { ok: false, status: 403, code: TASK_FORBIDDEN_EDIT, message: TASK_FORBIDDEN_EDIT } };
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return { ok: false, result: { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' } };
  }

  return { ok: true, task: taskRow as StoppedTaskRow, actor };
}

export async function resumeStoppedTask(params: {
  supabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<ServerActionResult> {
  const { supabase, profileId, workspaceId, refId } = params;
  const resolved = await resolveStoppedTask(params);
  if (!resolved.ok) return resolved.result;
  const { task, actor } = resolved;

  const { data, error } = await supabase.rpc('operator_resume_stopped_task', {
    p_workspace_id: workspaceId,
    p_task_id: task.id,
    p_actor_worker_id: actor.id,
  });
  if (error) {
    console.error('attention/queue/action: resume rpc error', error);
    return dbError();
  }
  const result = (data ?? null) as Record<string, unknown> | null;
  const rpcError =
    result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string })
      : null;
  if (rpcError?.code) {
    if (rpcError.code === 'no_available_agent') {
      return { ok: false, status: 409, code: 'no_available_agent', message: 'Нет доступных агентов для продолжения' };
    }
    if (rpcError.code === 'forbidden') {
      return { ok: false, status: 403, code: 'forbidden', message: 'Нет доступа' };
    }
    if (rpcError.code === 'task_not_found') {
      return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
    }
    if (rpcError.code === 'invalid_request') {
      return { ok: false, status: 400, code: 'invalid_request', message: 'Не удалось продолжить задачу' };
    }
    return { ok: false, status: 409, code: 'item_not_current', message: 'Пункт уже обработан' };
  }
  if (!result?.success) {
    console.error('attention/queue/action: resume rpc unexpected result', result);
    return dbError();
  }

  await broadcastTaskChanged(supabase, {
    workspace_id: workspaceId,
    task_id: task.id,
    source: 'attention_stopped_resume',
  });
  return {
    ok: true,
    data: {
      kind: 'stopped',
      action: 'resume',
      ref_id: refId,
      task_id: task.id,
      target_worker_id: result.target_worker_id,
      target_agent_name: result.target_agent_name,
    },
  };
}

export async function releaseStoppedTask(params: {
  supabase: any;
  profileId: string;
  workspaceId: string;
  refId: string;
}): Promise<ServerActionResult> {
  const { supabase, profileId, workspaceId, refId } = params;
  const resolved = await resolveStoppedTask(params);
  if (!resolved.ok) return resolved.result;
  const { task } = resolved;

  const { error: outboxError } = await supabase
    .from('dispatch_outbox')
    .update({ status: 'failed', error: 'Задача снята человеком' })
    .eq('task_id', task.id)
    .eq('status', 'pending');
  if (outboxError) {
    console.error('attention/queue/action: stopped release outbox error', outboxError);
    return dbError();
  }

  const metadata = { ...((task.metadata ?? {}) as Record<string, unknown>) };
  delete metadata.dispatch_blocked;

  const currentVersion = task.version ?? 0;
  const { data: updatedRow, error: updateError } = await supabase
    .from('tasks')
    .update({
      assigned_to: null,
      metadata,
      needs_human: false,
      version: currentVersion + 1,
    })
    .eq('id', task.id)
    .eq('version', currentVersion)
    .select('id')
    .maybeSingle();
  if (updateError) {
    console.error('attention/queue/action: stopped release update error', updateError);
    return dbError();
  }
  if (!updatedRow) {
    return { ok: false, status: 409, code: 'conflict', message: 'Задача изменилась — обновите очередь' };
  }

  await broadcastTaskChanged(supabase, {
    workspace_id: workspaceId,
    task_id: task.id,
    source: 'attention_stopped_release',
  });
  return {
    ok: true,
    data: { kind: 'stopped', action: 'release_task', ref_id: refId, task_id: task.id },
  };
}

/**
 * «Повторить» для failed-пункта без эскалации: operator_retry_escalation при
 * needs_human=false — no-op, поэтому отдельный путь через RPC
 * operator_retry_failed_task (миграция 214).
 */
export async function retryFailedTask(params: {
  supabase: any;
  profileId: string;
  workspaceId: string;
  taskId: string;
}): Promise<ServerActionResult> {
  const { supabase, profileId, workspaceId, taskId } = params;

  const { data: taskRow, error: taskError } = await supabase
    .from('tasks')
    .select('id, workspace_id, column, created_by, assigned_to, version, is_blocked, needs_human, metadata, active_claim_id')
    .eq('id', taskId)
    .maybeSingle();
  if (taskError) {
    console.error('attention/queue/action: failed retry task query error', taskError);
    return dbError();
  }
  if (!taskRow || taskRow.workspace_id !== workspaceId) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }

  const permission = await getTaskWritePermission(profileId, {
    workspace_id: workspaceId,
    created_by: (taskRow.created_by as string | null) ?? null,
    assigned_to: (taskRow.assigned_to as string | null) ?? null,
    column: taskRow.column as string,
  });
  if (!permission) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }
  if (!permission.canEdit) {
    return { ok: false, status: 403, code: TASK_FORBIDDEN_EDIT, message: TASK_FORBIDDEN_EDIT };
  }

  const actor = await getActiveWorkerInWorkspace(profileId, workspaceId);
  if (!actor) {
    return { ok: false, status: 404, code: 'task_not_found', message: 'Задача не найдена' };
  }

  const metadata = (taskRow.metadata ?? {}) as Record<string, unknown>;
  if (taskRow.needs_human === true || metadata.dispatch_blocked === true) {
    return { ok: false, status: 409, code: 'item_not_current', message: 'Пункт уже неактуален' };
  }
  if (taskRow.is_blocked === true) {
    return { ok: false, status: 409, code: 'task_blocked', message: 'Сначала снимите блокировку задачи' };
  }

  const { data: failedRun, error: runError } = await supabase
    .from('agent_runs')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('task_id', taskId)
    .eq('status', 'failed')
    .limit(1)
    .maybeSingle();
  if (runError) {
    console.error('attention/queue/action: failed run query error', runError);
    return dbError();
  }
  if (!failedRun) {
    return { ok: false, status: 409, code: 'item_not_current', message: 'Пункт уже обработан' };
  }

  const { data, error } = await supabase.rpc('operator_retry_failed_task', {
    p_workspace_id: workspaceId,
    p_task_id: taskId,
    p_actor_worker_id: actor.id,
  });
  const result = (data ?? null) as Record<string, unknown> | null;
  const code =
    result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string }).code
      : undefined;
  if (error || code) {
    const messages: Record<string, string> = {
      invalid_request: 'Не удалось запустить задачу повторно',
      forbidden: 'Нет доступа к рабочей области',
      task_not_found: 'Задача не найдена',
      task_done: 'Завершённую задачу нельзя запустить повторно',
      task_blocked: 'Сначала снимите блокировку задачи',
      task_already_claimed: 'Задача уже выполняется',
      agent_not_assigned: 'Задача не назначена активному AI-агенту',
      item_not_current: 'Пункт уже неактуален',
    };
    const statuses: Record<string, number> = {
      invalid_request: 400,
      forbidden: 403,
      task_not_found: 404,
      task_done: 409,
      task_blocked: 409,
      task_already_claimed: 409,
      agent_not_assigned: 409,
      item_not_current: 409,
    };
    return {
      ok: false,
      status: code ? statuses[code] ?? 409 : 500,
      code: code ?? 'rpc_error',
      message: code ? messages[code] ?? 'Не удалось запустить задачу повторно' : 'Не удалось запустить задачу повторно',
    };
  }
  if (!result?.success) {
    return { ok: false, status: 500, code: 'rpc_error', message: 'Не удалось запустить задачу повторно' };
  }

  await broadcastTaskChanged(supabase, {
    workspace_id: workspaceId,
    task_id: taskId,
    failed_retried: true,
  });
  return { ok: true, data: result };
}
