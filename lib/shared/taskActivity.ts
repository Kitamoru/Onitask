// lib/shared/taskActivity.ts
// Гард «следов человека» — ОДИН модуль на оба пути, которые уносят задачу:
// delete_task и undo(create_task | create_subtask).
//
// Зачем общий. До 2026-12-10 правило жило только в delete_task, а undo удалял
// задачу безусловно (`DELETE ... WHERE id = ...`). Агент мог «отменить»
// создание задачи, на которой человек уже оставил комментарий или вложение, и
// потерять её — ровно то, что delete_task запрещает. Две копии правила
// разойдутся так же, как разошлись две копии каскада (см. taskCascade.ts).
//
// Принцип fail-closed: удаление уносит только то, что создал сам агент. Любой
// след другого автора — включая NULL (авторство не установлено) — блокирует
// операцию целиком.

import { taskHasHumanActivity } from './errors';

// Тип построителя запросов намеренно свободный: модуль работает и с
// типизированным клиентом UI, и с нетипизированным агентским.
type AnyQueryBuilder = any;

export interface ActivityClient {
  from(table: string): AnyQueryBuilder;
}

export interface ForeignActivityScope {
  workspaceId: string;
  taskId: string;
  /** workers.id агента: его собственные следы удаление уносить вправе. */
  agentWorkerId: string;
}

/**
 * Бросает 409 task_has_human_activity, если на задаче (или её подзадачах) есть
 * следы другого автора. Ничего не пишет и не удаляет — только читает.
 */
export async function assertNoForeignActivity(
  supabase: ActivityClient,
  { workspaceId, taskId, agentWorkerId }: ForeignActivityScope,
): Promise<void> {
  const { data: subtaskRows } = await supabase
    .from('tasks')
    .select('id, created_by')
    .eq('workspace_id', workspaceId)
    .eq('parent_task_id', taskId);
  const subtasks = (subtaskRows ?? []) as Array<{
    id: string;
    created_by: string | null;
  }>;
  const subtaskIds = subtasks.map((row) => row.id);

  // Чужая подзадача — чужой вклад: каскад унёс бы её вместе с родителем.
  if (subtasks.some((row) => (row.created_by ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it has subtasks created by someone else — ask a human to delete or reassign them first',
    );
  }

  // Комментарии: блокируют только ЧУЖИЕ. Собственные комментарии агента
  // удаляются вместе с задачей (иначе агент, отчитавшийся о работе, не смог бы
  // убрать свою же задачу).
  const taskScope = [taskId, ...subtaskIds];
  const { data: commentRows } = await supabase
    .from('task_comments')
    .select('id, author_id')
    .eq('workspace_id', workspaceId)
    .in('task_id', taskScope)
    .is('deleted_at', null);
  const comments = (commentRows ?? []) as Array<{
    id: string;
    author_id: string | null;
  }>;
  if (comments.some((row) => (row.author_id ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it has comments written by someone else — ask a human to review them first',
    );
  }

  // Вложения: блокируют только ЧУЖИЕ. uploaded_by = воркер агента (MCP-путь
  // ops_terminal и hosted-runtime пишут его с 2026-12-10); NULL — авторство не
  // установлено, считается чужим.
  const { data: attachmentRows } = await supabase
    .from('task_attachments')
    .select('id, uploaded_by')
    .eq('workspace_id', workspaceId)
    .in('task_id', taskScope);
  const attachments = (attachmentRows ?? []) as Array<{
    id: string;
    uploaded_by: string | null;
  }>;
  if (attachments.some((row) => (row.uploaded_by ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it has attachments uploaded by someone else — ask a human to remove them first',
    );
  }

  // Связь затрагивает ДРУГУЮ задачу: удаление молча пересчитало бы её
  // блокировки. Связь уходит с задачей, только если её создал этот агент И
  // вторая задача тоже создана агентом (A4).
  const { data: relationRows } = await supabase
    .from('task_relations')
    .select('id, from_task_id, to_task_id, created_by')
    .eq('workspace_id', workspaceId)
    .or(`from_task_id.eq.${taskId},to_task_id.eq.${taskId}`);
  const relations = (relationRows ?? []) as Array<{
    id: string;
    from_task_id: string;
    to_task_id: string;
    created_by: string | null;
  }>;

  if (relations.some((row) => (row.created_by ?? null) !== agentWorkerId)) {
    throw taskHasHumanActivity(
      'it is linked to another task by a relation created by someone else',
    );
  }

  const otherTaskIds = Array.from(
    new Set(
      relations.map((row) =>
        row.from_task_id === taskId ? row.to_task_id : row.from_task_id,
      ),
    ),
  );
  if (otherTaskIds.length > 0) {
    const { data: otherRows } = await supabase
      .from('tasks')
      .select('id, created_by')
      .eq('workspace_id', workspaceId)
      .in('id', otherTaskIds);
    const others = (otherRows ?? []) as Array<{
      id: string;
      created_by: string | null;
    }>;
    if (others.some((row) => (row.created_by ?? null) !== agentWorkerId)) {
      throw taskHasHumanActivity(
        'it is linked to a task created by someone else — removing the task would silently change that task\'s blockers; remove the relation first (remove_relation) or ask a human',
      );
    }
  }
}
