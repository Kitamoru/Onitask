// lib/domain/agent/getTaskRelations.ts
// Read-only граф связей blocks задачи: прямые блокеры/заблокированные, BFS-граф
// до глубины 3 и критический путь по цепочке открытых блокеров (без циклов).
// Изоляция — workspace_id ключа; связи только relation_type='blocks'.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, taskNotFound, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';

export type RelationDirection = 'blocked_by' | 'blocks' | 'all';

export interface TaskRelationBrief {
  id: string;
  full_id: string | null;
  title: string;
  column: string;
  priority: string | null;
  assigned_to: string | null;
  is_blocked: boolean;
}

export interface TaskRelationGraphNode extends TaskRelationBrief {
  depth: number;
}

export interface TaskRelationEdge {
  from_task_id: string;
  to_task_id: string;
  relation_type: 'blocks';
}

export interface GetTaskRelationsResult {
  task: TaskRelationBrief;
  blocked_by: TaskRelationBrief[];
  blocks: TaskRelationBrief[];
  graph: {
    nodes: TaskRelationGraphNode[];
    edges: TaskRelationEdge[];
    truncated: boolean;
  } | null;
  critical_path: TaskRelationBrief[] | null;
  warnings: string[];
}

export interface GetTaskRelationsParams {
  key: AgentKeyContext;
  agentName?: string;
  task_id?: unknown;
  direction?: unknown;
  include_done?: unknown;
  max_depth?: unknown;
  max_nodes?: unknown;
}

const TASK_SELECT = 'id, full_id, title, column, priority, assigned_to, is_blocked';

function mapBrief(row: Record<string, unknown>): TaskRelationBrief {
  return {
    id: String(row.id),
    full_id: typeof row.full_id === 'string' ? row.full_id : null,
    title: typeof row.title === 'string' ? row.title : '',
    column: typeof row.column === 'string' ? row.column : 'backlog',
    priority: typeof row.priority === 'string' ? row.priority : null,
    assigned_to: typeof row.assigned_to === 'string' ? row.assigned_to : null,
    is_blocked: row.is_blocked === true,
  };
}

export async function getTaskRelations(
  params: GetTaskRelationsParams,
): Promise<DomainResult<GetTaskRelationsResult>> {
  try {
    if (typeof params.task_id !== 'string' || !params.task_id.trim()) {
      throw invalidParams('task_id is required.');
    }
    const taskId = params.task_id.trim();
    let direction: RelationDirection = 'all';
    if (params.direction !== undefined && params.direction !== null) {
      if (params.direction !== 'blocked_by' && params.direction !== 'blocks' && params.direction !== 'all') {
        throw invalidParams('direction must be blocked_by, blocks or all.');
      }
      direction = params.direction;
    }
    let includeDone = true;
    if (params.include_done !== undefined && params.include_done !== null) {
      if (typeof params.include_done !== 'boolean') {
        throw invalidParams('include_done must be a boolean.');
      }
      includeDone = params.include_done;
    }
    let maxDepth = 1;
    if (params.max_depth !== undefined && params.max_depth !== null) {
      if (
        typeof params.max_depth !== 'number' ||
        !Number.isInteger(params.max_depth) ||
        params.max_depth < 1 ||
        params.max_depth > 3
      ) {
        throw invalidParams('max_depth must be an integer between 1 and 3.');
      }
      maxDepth = params.max_depth;
    }
    let maxNodes = 50;
    if (params.max_nodes !== undefined && params.max_nodes !== null) {
      if (
        typeof params.max_nodes !== 'number' ||
        !Number.isInteger(params.max_nodes) ||
        params.max_nodes < 1 ||
        params.max_nodes > 100
      ) {
        throw invalidParams('max_nodes must be an integer between 1 and 100.');
      }
      maxNodes = params.max_nodes;
    }

    const supabase = getSupabaseClient() as any;
    const workspaceId = params.key.workspaceId;

    const { data: rootRow, error: rootError } = await supabase
      .from('tasks')
      .select(TASK_SELECT)
      .eq('workspace_id', workspaceId)
      .eq('id', taskId)
      .maybeSingle();
    if (rootError) {
      console.error('getTaskRelations: root task error', rootError);
      throw internalError('Failed to load task.');
    }
    if (!rootRow) throw taskNotFound();

    const taskMap = new Map<string, TaskRelationBrief>();
    const setTaskRow = (row: Record<string, unknown>): TaskRelationBrief => {
      const brief = mapBrief(row);
      taskMap.set(brief.id, brief);
      return brief;
    };
    const root = setTaskRow(rootRow as Record<string, unknown>);

    const loadTasksByIds = async (ids: string[]): Promise<void> => {
      const missing = [...new Set(ids)].filter((id) => !taskMap.has(id));
      if (missing.length === 0) return;
      const { data, error } = await supabase
        .from('tasks')
        .select(TASK_SELECT)
        .eq('workspace_id', workspaceId)
        .in('id', missing);
      if (error) {
        console.error('getTaskRelations: related tasks error', error);
        throw internalError('Failed to load related tasks.');
      }
      for (const row of (data ?? []) as Array<Record<string, unknown>>) setTaskRow(row);
    };

    const fetchRelations = async (
      column: 'from_task_id' | 'to_task_id',
      ids: string[],
    ): Promise<Array<{ from_task_id: string; to_task_id: string }>> => {
      if (ids.length === 0) return [];
      const { data, error } = await supabase
        .from('task_relations')
        .select('from_task_id, to_task_id')
        .eq('workspace_id', workspaceId)
        .eq('relation_type', 'blocks')
        .in(column, ids);
      if (error) {
        console.error('getTaskRelations: relations error', error);
        throw internalError('Failed to load task relations.');
      }
      return ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        from_task_id: String(row.from_task_id),
        to_task_id: String(row.to_task_id),
      }));
    };

    const [incoming, outgoing] = await Promise.all([
      fetchRelations('to_task_id', [taskId]),
      fetchRelations('from_task_id', [taskId]),
    ]);
    await loadTasksByIds([
      ...incoming.map((row) => row.from_task_id),
      ...outgoing.map((row) => row.to_task_id),
    ]);

    const includeTask = (task: TaskRelationBrief): boolean =>
      includeDone || task.column !== 'done';

    const blockedByBriefs =
      direction === 'blocks'
        ? []
        : [...new Set(incoming.map((row) => row.from_task_id))]
            .map((id) => taskMap.get(id))
            .filter((task): task is TaskRelationBrief => task != null && includeTask(task));
    const blocksBriefs =
      direction === 'blocked_by'
        ? []
        : [...new Set(outgoing.map((row) => row.to_task_id))]
            .map((id) => taskMap.get(id))
            .filter((task): task is TaskRelationBrief => task != null && includeTask(task));

    const warnings = new Set<string>();
    let graph: GetTaskRelationsResult['graph'] = null;
    let criticalPath: TaskRelationBrief[] | null = null;

    if (maxDepth > 1) {
      const nodeDepths = new Map<string, number>([[root.id, 0]]);
      const edgeKeys = new Map<string, TaskRelationEdge>();
      let truncated = false;
      let frontier = [root.id];

      for (let depth = 1; depth <= maxDepth; depth += 1) {
        if (frontier.length === 0) break;
        const [inRows, outRows] = await Promise.all([
          fetchRelations('to_task_id', frontier),
          fetchRelations('from_task_id', frontier),
        ]);
        const candidateIds = new Set<string>();
        for (const row of inRows) candidateIds.add(row.from_task_id);
        for (const row of outRows) candidateIds.add(row.to_task_id);
        await loadTasksByIds([...candidateIds]);
        const frontierSet = new Set(frontier);
        const nextFrontier: string[] = [];
        const consider = (neighborId: string) => {
          if (nodeDepths.has(neighborId)) return true;
          const neighbor = taskMap.get(neighborId);
          if (!neighbor || !includeTask(neighbor)) return false;
          if (nodeDepths.size >= maxNodes) {
            truncated = true;
            warnings.add('graph_truncated');
            return false;
          }
          nodeDepths.set(neighborId, depth);
          nextFrontier.push(neighborId);
          return true;
        };
        for (const row of inRows) {
          if (!frontierSet.has(row.to_task_id)) continue;
          const fromTask = taskMap.get(row.from_task_id);
          const toTask = taskMap.get(row.to_task_id);
          if (!fromTask || !toTask) continue;
          if (!includeTask(fromTask) || !includeTask(toTask)) continue;
          const key = row.from_task_id + '->' + row.to_task_id;
          edgeKeys.set(key, { from_task_id: row.from_task_id, to_task_id: row.to_task_id, relation_type: 'blocks' });
          consider(row.from_task_id);
        }
        for (const row of outRows) {
          if (!frontierSet.has(row.from_task_id)) continue;
          const fromTask = taskMap.get(row.from_task_id);
          const toTask = taskMap.get(row.to_task_id);
          if (!fromTask || !toTask) continue;
          if (!includeTask(fromTask) || !includeTask(toTask)) continue;
          const key = row.from_task_id + '->' + row.to_task_id;
          edgeKeys.set(key, { from_task_id: row.from_task_id, to_task_id: row.to_task_id, relation_type: 'blocks' });
          consider(row.to_task_id);
        }
        frontier = nextFrontier;
        if (truncated) break;
      }

      const edges = [...edgeKeys.values()].filter(
        (edge) => nodeDepths.has(edge.from_task_id) && nodeDepths.has(edge.to_task_id),
      );
      const nodes: TaskRelationGraphNode[] = [...nodeDepths.entries()]
        .map(([id, depthValue]) => {
          const brief = taskMap.get(id);
          return brief ? { ...brief, depth: depthValue } : null;
        })
        .filter((node): node is TaskRelationGraphNode => node !== null)
        .sort((a, b) => a.depth - b.depth || a.title.localeCompare(b.title));
      graph = { nodes, edges, truncated };

      const blockersOf = new Map<string, string[]>();
      for (const edge of edges) {
        const list = blockersOf.get(edge.to_task_id) ?? [];
        list.push(edge.from_task_id);
        blockersOf.set(edge.to_task_id, list);
      }
      let cycleDetected = false;
      const memo = new Map<string, string[]>();
      const visiting = new Set<string>();
      const longestChain = (id: string): string[] => {
        const cached = memo.get(id);
        if (cached) return cached;
        if (visiting.has(id)) {
          cycleDetected = true;
          return [id];
        }
        visiting.add(id);
        let best: string[] = [id];
        for (const blockerId of blockersOf.get(id) ?? []) {
          const blocker = taskMap.get(blockerId);
          if (!blocker || blocker.column === 'done') continue;
          const chain = longestChain(blockerId);
          if (chain.includes(id)) {
            cycleDetected = true;
            continue;
          }
          const candidate = [id, ...chain];
          if (candidate.length > best.length) best = candidate;
        }
        visiting.delete(id);
        memo.set(id, best);
        return best;
      };
      const pathIds = longestChain(root.id);
      if (cycleDetected) warnings.add('cycle_detected');
      criticalPath = pathIds
        .map((id) => taskMap.get(id))
        .filter((task): task is TaskRelationBrief => Boolean(task));
    }

    return {
      success: true,
      task: root,
      blocked_by: blockedByBriefs,
      blocks: blocksBriefs,
      graph,
      critical_path: criticalPath,
      warnings: [...warnings],
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('getTaskRelations: unexpected error', error);
    throw internalError('Failed to load task relations.');
  }
}
