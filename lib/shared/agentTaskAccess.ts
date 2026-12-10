// lib/shared/agentTaskAccess.ts
// TASK-PERM / SUB-01 на агентской поверхности (MCP + REST /api/agent/*).
//
// Зачем отдельный модуль. Права на запись в задачу уже описаны ОДНИМ чистым
// правилом — `getTaskPermission` / `getSubtaskPermission`
// (src/lib/taskPermissions.ts). Им пользуются UI и PATCH /api/tasks/[id].
// Агентская поверхность ходит в БД через service_role (RLS не применяется),
// поэтому правило обязано быть вызвано ЯВНО — иначе агент получил бы право
// писать в любую задачу своей доски. Здесь это единственное место вызова.
//
// Роль агента. Схема workers (001_init): «role: owner/admin/member/viewer для
// людей; NULL для агентов». Агент НИКОГДА не админ: в правило передаётся
// role = null, даже если строка воркера по какой-то причине получила роль.
// Значит агент правит только то, что сам создал или что ему назначено —
// ровно «при наличии доступа согласно политике ролей».
//
// Что этот модуль НЕ делает: не двигает задачи между колонками (INV-04 —
// только move_task / ops_terminal) и не снимает эскалацию (needs_human).
//
// ПОТОЛОК ПО ВЛАДЕЛЬЦУ КЛЮЧА (2026-12-09). Принцип: агент не вправе делать то,
// что не вправе сделать человек, выпустивший ключ. Поэтому действие разрешено
// только если И агент (автор/исполнитель), И владелец ключа могут его совершить
// по тому же чистому правилу. Последствие осознанное: если задачу создал другой
// человек и назначил агенту, а владелец ключа на неё прав не имеет — агент её
// не редактирует.
//
// СО-АВТОРСТВО. Задачу, созданную ЭТИМ агентом, владелец ключа считается
// создавшим сам: агент работает по поручению человека, и иначе агент не смог бы
// править собственные задачи (созданные через create_task). Чужие агенты такого
// права не дают — сравнение идёт с воркером агента ЭТОГО ключа.

import { getSupabaseClient, resolveAgentWorkerId } from './mcpAuth';
import { taskNotFound, taskForbidden, workerNotFound } from './errors';
import {
  getSubtaskPermission,
  type TaskPermission,
} from '@/lib/taskPermissions';

/** Поля, по которым считаются права (минимум, как у PATCH-роута). */
export interface AgentTaskRow {
  id: string;
  workspace_id: string;
  parent_task_id: string | null;
  created_by: string | null;
  assigned_to: string | null;
  column: string;
  version: number;
  needs_human: boolean;
  title: string;
  description: string | null;
  priority: string;
  deadline: string | null;
  tags: string[];
  complexity: number | null;
}

const TASK_COLUMNS =
  'id, workspace_id, parent_task_id, created_by, assigned_to, "column", version, ' +
  'needs_human, title, description, priority, deadline, tags, complexity';

/**
 * Задача в СВОЕЙ доске или 404. Чужая доска отвечает тем же 404, что и
 * несуществующая задача — агент не должен подтверждать существование чужого.
 */
export async function loadAgentTask(
  workspaceId: string,
  taskId: string,
): Promise<AgentTaskRow> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('tasks')
    .select(TASK_COLUMNS)
    .eq('workspace_id', workspaceId)
    .eq('id', taskId)
    .maybeSingle();

  if (error || !data) throw taskNotFound();
  return data as unknown as AgentTaskRow;
}

/**
 * Родитель подзадачи (или null для самостоятельной задачи / гонки с
 * ON DELETE CASCADE) — тот же запасной путь, что loadSubtaskParent в
 * PATCH /api/tasks/[id].
 */
export async function loadAgentTaskParent(
  workspaceId: string,
  parentTaskId: string | null,
): Promise<{ created_by: string | null; assigned_to: string | null } | null> {
  if (!parentTaskId) return null;
  const supabase = getSupabaseClient();
  const { data } = await supabase
    .from('tasks')
    .select('created_by, assigned_to')
    .eq('workspace_id', workspaceId)
    .eq('id', parentTaskId)
    .maybeSingle();
  return (
    (data as { created_by: string | null; assigned_to: string | null } | null) ??
    null
  );
}

/** workers.id агента в этой доске (INV-04: создаётся на первом же вызове). */
export async function requireAgentWorkerId(
  agentName: string,
  workspaceId: string,
): Promise<string> {
  const workerId = await resolveAgentWorkerId(agentName, workspaceId);
  if (!workerId) throw workerNotFound(agentName);
  return workerId;
}

/**
 * Владелец ключа — человек, выпустивший ключ. null означает «ключ без активного
 * владельца-человека»: чтение работает, любая мутация запрещена (fail-closed).
 */
export interface AgentKeyOwner {
  workerId: string;
  role: string | null;
}

export function keyOwnerFromContext(key: {
  keyOwnerWorkerId: string | null;
  keyOwnerRole: string | null;
}): AgentKeyOwner | null {
  return key.keyOwnerWorkerId
    ? { workerId: key.keyOwnerWorkerId, role: key.keyOwnerRole }
    : null;
}

type OwnerSubject = {
  created_by: string | null;
  assigned_to: string | null;
};

/**
 * Строка задачи «глазами владельца ключа»: если её создал агент этого ключа,
 * владелец считается со-автором. Остальное не меняется — исполнительство не
 * делегируется (владелец не становится исполнителем чужой задачи).
 */
function asSeenByOwner<T extends OwnerSubject>(
  row: T | null,
  agentWorkerId: string,
  owner: AgentKeyOwner,
): T | null {
  if (!row) return null;
  return row.created_by === agentWorkerId
    ? { ...row, created_by: owner.workerId }
    : row;
}

/**
 * Единственная точка проверки прав агента на запись в задачу.
 *
 * Бросает 403 task_forbidden, если агент не автор и не исполнитель
 * (с учётом наследования владения подзадачи от родителя) ИЛИ если то же самое
 * не вправе сделать владелец ключа.
 */
export function assertAgentCanEdit(
  task: Pick<AgentTaskRow, 'created_by' | 'assigned_to' | 'column'>,
  parent: OwnerSubject | null,
  agentWorkerId: string,
  owner: AgentKeyOwner | null,
): TaskPermission {
  // role = null намеренно и всегда: агент не owner/admin (см. шапку модуля).
  const agentPermission = getSubtaskPermission(
    task,
    parent,
    { workerId: agentWorkerId, role: null },
  );
  if (!agentPermission.canEdit) throw taskForbidden();

  if (!owner) {
    throw taskForbidden(
      'API key has no active human owner; agent mutations are not permitted.',
    );
  }

  const ownerPermission = getSubtaskPermission(
    asSeenByOwner(task, agentWorkerId, owner),
    asSeenByOwner(parent, agentWorkerId, owner),
    { workerId: owner.workerId, role: owner.role },
  );
  if (!ownerPermission.canEdit) {
    throw taskForbidden(
      'The user who issued this API key is not allowed to edit this task; the agent cannot do it either.',
    );
  }

  return agentPermission;
}

/**
 * delete_task — удалять вправе только автор задачи (или админ доски).
 * Исполнитель правит и двигает, но НЕ удаляет — ровно как canDelete в UI
 * (src/lib/taskPermissions.ts). Агент не админ (role = null), поэтому на
 * практике он может удалить только то, что создал сам.
 *
 * Потолок по владельцу ключа — тот же принцип, что в assertAgentCanEdit:
 * действие разрешено, только если и агент, и человек, выпустивший ключ, могут
 * его совершить. Со-авторство действует и здесь: задачу, созданную этим
 * агентом, владелец ключа считает созданной сам.
 */
export function assertAgentCanDelete(
  task: Pick<AgentTaskRow, 'created_by' | 'assigned_to' | 'column'>,
  parent: OwnerSubject | null,
  agentWorkerId: string,
  owner: AgentKeyOwner | null,
): void {
  const agentPermission = getSubtaskPermission(task, parent, {
    workerId: agentWorkerId,
    role: null,
  });
  if (!agentPermission.canDelete) {
    throw taskForbidden(
      'Agent may only delete tasks it created (assignees can edit and move, but not delete).',
    );
  }

  if (!owner) {
    throw taskForbidden(
      'API key has no active human owner; agent mutations are not permitted.',
    );
  }

  const ownerPermission = getSubtaskPermission(
    asSeenByOwner(task, agentWorkerId, owner),
    asSeenByOwner(parent, agentWorkerId, owner),
    { workerId: owner.workerId, role: owner.role },
  );
  if (!ownerPermission.canDelete) {
    throw taskForbidden(
      'The user who issued this API key is not allowed to delete this task; the agent cannot do it either.',
    );
  }
}

/**
 * add_comment — комментарий агента в ленту задачи.
 *
 * Отличие от assertAgentCanEdit ОСОЗНАННОЕ (решение 2026-12-10, E3): потолок по
 * владельцу ключа здесь НЕ применяется. Комментарий не меняет состояние задачи
 * (не двигает, не правит поля, не снимает эскалацию) — это единственный
 * канал, которым агент отвечает человеку, и запрет комментировать задачу,
 * которую агент ведёт, оставил бы его без голоса. Правило агента — то же:
 * создатель или исполнитель (с наследованием владения подзадачи от родителя).
 */
export function assertAgentCanComment(
  task: Pick<AgentTaskRow, 'created_by' | 'assigned_to' | 'column'>,
  parent: OwnerSubject | null,
  agentWorkerId: string,
): void {
  const permission = getSubtaskPermission(task, parent, {
    workerId: agentWorkerId,
    role: null,
  });
  if (!permission.canEdit) {
    throw taskForbidden(
      'Agent may only comment on tasks it created or is assigned to.',
    );
  }
}

/**
 * move_task(claim) — «взять задачу в работу». Разрешено ровно там, где это
 * разрешено UI-правилом canClaim (backlog + нет исполнителя), либо там, где у
 * стороны уже есть canEdit. Оба участника — агент и владелец ключа.
 */
export function assertAgentCanClaim(
  task: Pick<AgentTaskRow, 'created_by' | 'assigned_to' | 'column'>,
  parent: OwnerSubject | null,
  agentWorkerId: string,
  owner: AgentKeyOwner | null,
): void {
  if (!owner) {
    throw taskForbidden(
      'API key has no active human owner; agent mutations are not permitted.',
    );
  }

  const agentPermission = getSubtaskPermission(task, parent, {
    workerId: agentWorkerId,
    role: null,
  });
  const ownerPermission = getSubtaskPermission(
    asSeenByOwner(task, agentWorkerId, owner),
    asSeenByOwner(parent, agentWorkerId, owner),
    { workerId: owner.workerId, role: owner.role },
  );

  // canClaim уже кодирует «не исполнитель + backlog + нет исполнителя»;
  // дублировать предикат нельзя — правило одно.
  const agentMayTake = agentPermission.canEdit || agentPermission.canClaim;
  const ownerMayTake = ownerPermission.canEdit || ownerPermission.canClaim;

  if (!agentMayTake || !ownerMayTake) {
    throw taskForbidden(
      'Claiming a task is only allowed from backlog when it has no assignee, and only if the user who issued this API key could do it too.',
    );
  }
}

/**
 * Исполнитель по ссылке вида source_id (как `assignee` в create_task):
 * профиль-uuid человека либо 'agent::<name>' / голое имя агента.
 * Возвращает строку воркера ТОЛЬКО если он активен и из этой доски —
 * иначе 404, чтобы не подтверждать существование чужого воркера.
 */
export async function resolveAssigneeWorker(
  workspaceId: string,
  assignee: string,
): Promise<{ id: string; type: 'human' | 'agent'; is_active: boolean }> {
  const supabase = getSupabaseClient();

  const { data: direct } = await supabase
    .from('workers')
    .select('id, type, is_active')
    .eq('source_id', assignee)
    .eq('workspace_id', workspaceId)
    .eq('is_active', true)
    .maybeSingle();

  const worker =
    direct ??
    (
      await supabase
        .from('workers')
        .select('id, type, is_active')
        .eq('source_id', `agent::${assignee}`)
        .eq('workspace_id', workspaceId)
        .eq('is_active', true)
        .maybeSingle()
    ).data;

  if (!worker) throw workerNotFound(assignee);
  return worker as { id: string; type: 'human' | 'agent'; is_active: boolean };
}
