// lib/domain/agent/completeSubtask.ts
// SUB-01 (миграция 164): агент закрывает СОБСТВЕННУЮ подзадачу с обязательным
// результатом, который публикуется в ленту родителя.
//
// Зачем отдельный инструмент, а не move_task. Подзадача агента — внутренний
// пункт его работы над родителем, а не самостоятельная агентская задача:
// назначать её агенту нельзя (ADR SUB-01), в dispatch_outbox/ops_lease она не
// попадает. Значит и закрывать её через move_task нельзя — иначе подзадача
// уходит в «Сделано» без результата, и человек не видит, что именно сделано.
//
// Что делает инструмент:
//   · проверяет права (наследуются от родителя) ДО списания квоты;
//   · требует непустой результат;
//   · одним UPDATE пишет metadata.subtask_result + переводит подзадачу в done.
//     Триггер merge_subtask_on_done (164) в той же транзакции публикует
//     результат комментарием source='subtask' в ленту РОДИТЕЛЯ — атомарно:
//     либо есть и результат, и закрытие, либо нет ни того, ни другого.
//
// Чего инструмент НЕ делает: не назначает агента исполнителем подзадачи (это
// создало бы двойное исполнение через dispatch_outbox/ops_lease), не закрывает
// подзадачи с исполнителем-человеком и не трогает колонку родителя.

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '../../shared/mcpAuth';
import {
  loadAgentTask,
  loadAgentTaskParent,
  requireAgentWorkerId,
  assertAgentCanEdit,
  keyOwnerFromContext,
} from '../../shared/agentTaskAccess';
import {
  invalidParams,
  taskForbidden,
  taskEscalated,
  versionConflict,
  internalError,
  subtaskAssignedToHuman,
  subtaskAlreadyDone,
} from '../../shared/errors';
import type {
  CompleteSubtaskParams,
  CompleteSubtaskResult,
  DomainResult,
} from '../../shared/types';

/**
 * Потолок результата. Триггер merge_subtask_on_done обрезает текст до 1200
 * символов (тело комментария ограничено 2000 с шапкой), поэтому длиннее
 * отклоняем явно — молча терять часть результата нельзя.
 */
const MAX_RESULT_LENGTH = 1200;

export async function completeSubtask(
  params: CompleteSubtaskParams,
): Promise<DomainResult<CompleteSubtaskResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Валидация ---------------------------------------------------------------
  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }
  if (
    params.version === undefined ||
    params.version === null ||
    typeof params.version !== 'number'
  ) {
    throw invalidParams('version is required for complete_subtask.');
  }
  if (typeof params.result !== 'string') {
    throw invalidParams('result is required (string).');
  }
  const result = params.result.trim();
  if (result.length === 0) {
    throw invalidParams(
      'result must not be empty: a subtask cannot be closed without a result.',
    );
  }
  if (result.length > MAX_RESULT_LENGTH) {
    throw invalidParams(
      `result must be at most ${MAX_RESULT_LENGTH} characters.`,
    );
  }

  // --- Подзадача + права (ДО квоты: запрещённый вызов её не списывает) ---------
  const subtask = await loadAgentTask(workspaceId, params.task_id);
  if (!subtask.parent_task_id) {
    throw invalidParams(
      'complete_subtask works only on a subtask. Close a standalone task with ops_terminal.',
    );
  }

  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  const parent = await loadAgentTaskParent(
    workspaceId,
    subtask.parent_task_id,
  );
  assertAgentCanEdit(
    subtask,
    parent,
    agentWorkerId,
    keyOwnerFromContext(key),
  );

  if (subtask.needs_human === true) throw taskEscalated();

  // Подзадача с исполнителем-человеком закрывается только этим человеком через
  // ревью — агент не подменяет его ни при каких условиях.
  if (subtask.assigned_to) throw subtaskAssignedToHuman();

  // Агент закрывает только то, что создал сам: подзадача — его собственный
  // пункт работы над родителем.
  if (subtask.created_by !== agentWorkerId) {
    throw taskForbidden(
      'An agent may only complete subtasks it created itself.',
    );
  }

  if (subtask.column === 'done') throw subtaskAlreadyDone();

  // --- Квота (A-3) -------------------------------------------------------------
  await checkAndDecrementQuota(workspaceId, agentName, 'work');

  // --- metadata: читаем текущее, чтобы не затереть чужие ключи -----------------
  // Гонку закрывает CAS по version ниже: любая параллельная запись в строку
  // поднимает версию (trg_bump_task_version), и наш UPDATE не применится.
  const { data: metaRow, error: metaError } = await supabase
    .from('tasks')
    .select('metadata')
    .eq('workspace_id', workspaceId)
    .eq('id', subtask.id)
    .maybeSingle();

  if (metaError) {
    console.error('Complete subtask metadata read error:', metaError);
    throw internalError('Failed to read subtask metadata.');
  }

  const metadata = {
    ...((metaRow?.metadata ?? {}) as Record<string, unknown>),
    subtask_result: result,
    // Триггер подписывает комментарий в ленте родителя этим воркером —
    // раньше он брал assigned_to, а у агентской подзадачи его нет, и в ленте
    // появлялся ложный «Исполнитель» / author_type = 'human'.
    subtask_result_author: agentWorkerId,
    subtask_result_at: new Date().toISOString(),
  };

  const stateBefore = {
    column: subtask.column,
    assigned_to: subtask.assigned_to,
    version: subtask.version,
  };

  // --- Атомарная запись: результат + закрытие одним UPDATE ---------------------
  const { data: updatedRows, error: updateError } = await supabase
    .from('tasks')
    .update({
      column: 'done',
      is_inbox: false,
      updated_at: new Date().toISOString(),
      metadata,
    })
    .eq('workspace_id', workspaceId)
    .eq('id', subtask.id)
    .eq('version', params.version) // optimistic lock (INV-09)
    .select('id');

  if (updateError) {
    console.error('Complete subtask update error:', updateError);
    throw internalError('Failed to complete subtask.');
  }
  if (!updatedRows || updatedRows.length === 0) {
    throw versionConflict();
  }

  // Свежая версия: bump_task_version (046) инкрементирует её триггером.
  const { data: freshRow } = await supabase
    .from('tasks')
    .select('version')
    .eq('id', subtask.id)
    .maybeSingle();
  const newVersion = (freshRow?.version as number) ?? params.version + 1;

  // --- Аудит -------------------------------------------------------------------
  await logAgentEvent(
    workspaceId,
    agentName,
    'complete_subtask',
    subtask.id,
    `Completed subtask: ${subtask.title}`,
    {
      parent_task_id: subtask.parent_task_id,
      result_length: result.length,
    },
    stateBefore,
  );

  return {
    success: true,
    subtask_id: subtask.id,
    parent_task_id: subtask.parent_task_id,
    column: 'done',
    version: newVersion,
    completed_at: new Date().toISOString(),
  };
}
