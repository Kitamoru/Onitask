// lib/domain/agent/undo.ts
// MCP Contract v0.8.0 §4.9.
// Memento pattern: restores task state from agent_events.state_before.
// Constraints: 5-minute window; only events of the current agent_name.
//
// Что изменилось 2026-12-10 (разбор пробелов MCP):
//  · ветки create_task / create_subtask удаляли задачу БЕЗ проверки чужой
//    активности — undo обходил гард delete_task и мог унести человеческий
//    комментарий, вложение или чужую связь. Теперь действует то же правило
//    (assertNoForeignActivity), fail-closed.
//  · восстанавливающие ветки писали UPDATE без workspace_id и без CAS по
//    version: параллельная правка человека затиралась молча. Теперь каждая
//    запись идёт с .eq('workspace_id') и .eq('version', прочитанная версия).
//  · если в state_before есть version, undo отказывает, когда задача изменилась
//    после события: триггер bump_task_version ставит version = OLD.version + 1
//    на каждый UPDATE, поэтому «сразу после события» версия равна
//    state_before.version + 1, а любое следующее изменение её увеличивает.
//  · удаление идёт через общий deleteTaskCascade (связи, история, объекты в
//    бакете), а аудит пишется с task_id = null — иначе FK ON DELETE CASCADE
//    унёс бы событие вместе с задачей.

import {
  getSupabaseClient,
  logAgentEvent,
  resolveAgentWorkerId,
} from '../../shared/mcpAuth';
import { stampTaskMoveActor } from '../../shared/taskMoveActor';
import { requireAgentWorkerId } from '../../shared/agentTaskAccess';
import {
  DomainError,
  invalidParams,
  internalError,
  versionConflict,
} from '../../shared/errors';
import { assertNoForeignActivity } from '../../shared/taskActivity';
import {
  deleteTaskCascade,
  type CascadeClient,
} from '../../shared/taskCascade';
import type { UndoParams, UndoResult, DomainResult } from '../../shared/types';

const UNDO_WINDOW_MINUTES = 5;

/** Поля, которые update_task вправе восстановить из state_before. */
const RESTORABLE_UPDATE_FIELDS = [
  'title',
  'description',
  'priority',
  'deadline',
  'tags',
  'complexity',
  'assigned_to',
] as const;

type StateBefore = Record<string, unknown>;

/**
 * Патч восстановления по инструменту события. Бросает invalid_params для
 * инструментов, которые undo не поддерживает.
 */
function restorePatch(tool: string, stateBefore: StateBefore): Record<string, unknown> {
  switch (tool) {
    case 'move_task': {
      if (typeof stateBefore.column !== 'string') {
        throw invalidParams('This event has no restorable column. Cannot undo.');
      }
      return {
        column: stateBefore.column,
        assigned_to: (stateBefore.assigned_to as string | null) ?? null,
        is_inbox: (stateBefore.is_inbox as boolean) ?? false,
      };
    }
    case 'escalate_task':
      return {
        needs_human: (stateBefore.needs_human as boolean) ?? false,
        escalation_reason: (stateBefore.escalation_reason as string | null) ?? null,
      };
    case 'handoff_task': {
      const patch: Record<string, unknown> = {
        handoff_to: (stateBefore.handoff_to as string | null) ?? null,
        handoff_notes: (stateBefore.handoff_notes as string | null) ?? null,
      };
      // handoff_task(move_to_column) переносил задачу — undo обязан вернуть и
      // колонку, иначе отмена была бы частичной и молча оставляла задачу в
      // новой колонке.
      if (typeof stateBefore.column === 'string') {
        patch.column = stateBefore.column;
      }
      return patch;
    }
    case 'update_task': {
      const restorable: Record<string, unknown> = {};
      for (const field of RESTORABLE_UPDATE_FIELDS) {
        if (field in stateBefore) restorable[field] = stateBefore[field];
      }
      if (Object.keys(restorable).length === 0) {
        throw invalidParams('This event has no restorable fields. Cannot undo.');
      }
      return restorable;
    }
    default:
      throw invalidParams(`Undo not supported for tool: ${tool}`);
  }
}

export async function undo(
  params: UndoParams,
): Promise<DomainResult<UndoResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  if (!params.event_id) throw invalidParams('event_id is required.');

  // --- Событие (только своё имя агента и своя доска) --------------------------
  const { data: event, error: fetchError } = await supabase
    .from('agent_events')
    .select('*')
    .eq('id', params.event_id)
    .eq('workspace_id', workspaceId)
    .eq('agent_name', agentName)
    .maybeSingle();

  if (fetchError || !event) throw internalError('Event not found.');

  if ((event.is_undone as boolean) === true) {
    return { success: true, restored: false };
  }

  // --- Окно 5 минут -----------------------------------------------------------
  const eventTime = new Date(event.created_at as string);
  const diffMinutes = (Date.now() - eventTime.getTime()) / 60000;
  if (diffMinutes > UNDO_WINDOW_MINUTES) {
    throw new DomainError(
      410,
      'undo_window_expired',
      `Undo window expired: event is ${Math.round(diffMinutes)} minutes old (max ${UNDO_WINDOW_MINUTES} minutes).`,
    );
  }

  // --- state_before (колонка, фолбэк на metadata для старых строк) -------------
  const metadata = (event.metadata as Record<string, unknown>) ?? {};
  const stateBefore =
    (event.state_before as StateBefore | null) ??
    (metadata.state_before as StateBefore | null);

  if (!stateBefore) {
    throw invalidParams(
      'This event does not have state_before data. Cannot undo.',
    );
  }

  const tool = event.tool as string;
  const taskId = event.task_id as string | null;
  if (!taskId) {
    throw invalidParams('This event is not bound to a task. Cannot undo.');
  }

  const isDeleteBranch = tool === 'create_task' || tool === 'create_subtask';

  // --- Текущая строка задачи: CAS и «задачи уже нет» --------------------------
  const { data: taskRow } = await supabase
    .from('tasks')
    .select('id, version')
    .eq('workspace_id', workspaceId)
    .eq('id', taskId)
    .maybeSingle();

  const markUndone = async () => {
    await supabase
      .from('agent_events')
      .update({ is_undone: true })
      .eq('id', params.event_id)
      .eq('workspace_id', workspaceId);
  };

  // Задачу успели удалить (человек, каскад родителя, прошлый undo) — отменять
  // нечего. Идемпотентно: помечаем событие и не падаем.
  if (!taskRow) {
    await markUndone();
    await logAgentEvent(
      workspaceId,
      agentName,
      'undo',
      null,
      `Nothing to undo: task of ${tool} no longer exists`,
      { original_event_id: params.event_id, original_tool: tool },
      null,
    );
    return { success: true, restored: false };
  }

  const currentVersion = taskRow.version as number;

  // --- «Задача изменилась после события» --------------------------------------
  const versionBefore = stateBefore.version;
  if (
    typeof versionBefore === 'number' &&
    currentVersion !== versionBefore + 1
  ) {
    throw new DomainError(
      409,
      'version_conflict',
      `Task changed since this event (expected version ${versionBefore + 1}, found ${currentVersion}). Undo the latest change first, or ask a human.`,
    );
  }

  let restored = false;
  let auditTaskId: string | null = taskId;

  if (isDeleteBranch) {
    // Те же правила, что у delete_task: чужой комментарий/вложение/подзадача/
    // связь блокируют удаление целиком.
    const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
    await assertNoForeignActivity(supabase, {
      workspaceId,
      taskId,
      agentWorkerId,
    });

    const cascade = await deleteTaskCascade(
      supabase as unknown as CascadeClient,
      taskId,
    );
    if (cascade.error) {
      console.error('Undo delete error:', cascade.error);
      throw internalError('Failed to undo task creation.');
    }
    restored = true;
    // FK ON DELETE CASCADE унёс бы событие вместе с задачей.
    auditTaskId = null;
  } else {
    const patch = restorePatch(tool, stateBefore);
    const { data: updatedRows, error: updateError } = await supabase
      .from('tasks')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('workspace_id', workspaceId)
      .eq('id', taskId)
      .eq('version', currentVersion)
      .select('id, version');

    if (updateError) {
      console.error('Undo update error:', updateError);
      throw internalError('Failed to undo.');
    }
    if (!updatedRows || updatedRows.length === 0) {
      throw versionConflict();
    }
    restored = true;

    // Актор перемещения (HIST-ACTOR): восстановление колонки — перемещение.
    // Worker агента берём НЕ через requireAgentWorkerId: отсутствие worker-а
    // не должно ломать отмену — строка истории просто останется без актора.
    if ('column' in patch) {
      await stampTaskMoveActor(supabase, {
        taskId,
        taskVersion: (updatedRows[0]?.version as number | undefined) ?? null,
        actorWorkerId: await resolveAgentWorkerId(agentName, workspaceId),
        source: 'undo',
      });
    }
  }

  await markUndone();

  await logAgentEvent(
    workspaceId,
    agentName,
    'undo',
    auditTaskId,
    `Undid previous action: ${tool}`,
    {
      original_event_id: params.event_id,
      original_tool: tool,
    },
    null,
  );

  return { success: true, restored };
}