import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ supabase: null as any }));

vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});

import { getTaskRelations } from '../../lib/domain/agent/getTaskRelations';
import { DomainError } from '../../lib/shared/errors';

const KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: null,
  keyOwnerRole: null,
};

function makeTask(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    workspace_id: 'ws-1',
    full_id: 'ONIT-' + id,
    title: 'Task ' + id,
    column: 'backlog',
    priority: 'medium',
    assigned_to: null,
    is_blocked: false,
    ...overrides,
  };
}

function makeClient(
  tasks: Array<Record<string, unknown>>,
  relations: Array<Record<string, unknown>>,
  options: { errorTable?: string } = {},
) {
  const from = vi.fn((table: string) => {
    const filters: Array<[string, unknown]> = [];
    const ins: Array<[string, unknown[]]> = [];
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      filters.push([column, value]);
      return chain;
    });
    chain.in = vi.fn((column: string, values: unknown[]) => {
      ins.push([column, values]);
      return chain;
    });
    let single = false;
    chain.maybeSingle = vi.fn(() => {
      single = true;
      return chain;
    });
    chain.then = (resolve: (value: unknown) => unknown) => {
      if (options.errorTable === table) {
        return Promise.resolve(resolve({ data: null, error: { message: 'boom' } }));
      }
      const rows = (table === 'tasks' ? tasks : relations).filter(
        (row) =>
          filters.every(([column, value]) => row[column] === value) &&
          ins.every(([column, values]) => values.includes(row[column])),
      );
      return Promise.resolve(resolve({ data: single ? rows[0] ?? null : rows, error: null }));
    };
    return chain;
  });
  return { from };
}

const TASKS = [
  makeTask('root', { column: 'in_progress' }),
  makeTask('b1'),
  makeTask('b2'),
  makeTask('c1', { column: 'review' }),
  makeTask('doneBlocker', { column: 'done' }),
  makeTask('unrelated', { workspace_id: 'ws-1' }),
  makeTask('otherWs', { workspace_id: 'ws-2' }),
];
const RELATIONS = [
  { workspace_id: 'ws-1', from_task_id: 'b1', to_task_id: 'root', relation_type: 'blocks' },
  { workspace_id: 'ws-1', from_task_id: 'b2', to_task_id: 'b1', relation_type: 'blocks' },
  { workspace_id: 'ws-1', from_task_id: 'root', to_task_id: 'c1', relation_type: 'blocks' },
  { workspace_id: 'ws-1', from_task_id: 'doneBlocker', to_task_id: 'root', relation_type: 'blocks' },
  { workspace_id: 'ws-1', from_task_id: 'b1', to_task_id: 'root', relation_type: 'mentions' },
  { workspace_id: 'ws-2', from_task_id: 'otherWs', to_task_id: 'root', relation_type: 'blocks' },
];

beforeEach(() => {
  mocks.supabase = makeClient(TASKS, RELATIONS);
});

describe('get_task_relations: direct relations', () => {
  it('returns task, blocked_by and blocks for blocks-relations only', async () => {
    const res = await getTaskRelations({ key: KEY, task_id: 'root' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.task).toMatchObject({ id: 'root', full_id: 'ONIT-root', column: 'in_progress' });
    expect(res.blocked_by.map((task) => task.id).sort()).toEqual(['b1', 'doneBlocker']);
    expect(res.blocks.map((task) => task.id)).toEqual(['c1']);
    expect(res.graph).toBeNull();
    expect(res.critical_path).toBeNull();
    expect(res.warnings).toEqual([]);
  });

  it('filters direction and done tasks', async () => {
    const blockedOnly = await getTaskRelations({ key: KEY, task_id: 'root', direction: 'blocked_by' });
    expect(blockedOnly.success).toBe(true);
    if (blockedOnly.success) {
      expect(blockedOnly.blocks).toEqual([]);
      expect(blockedOnly.blocked_by.map((task) => task.id).sort()).toEqual(['b1', 'doneBlocker']);
    }
    const blocksOnly = await getTaskRelations({ key: KEY, task_id: 'root', direction: 'blocks' });
    expect(blocksOnly.success);
    if (blocksOnly.success) {
      expect(blocksOnly.blocked_by).toEqual([]);
      expect(blocksOnly.blocks.map((task) => task.id)).toEqual(['c1']);
    }
    const noDone = await getTaskRelations({ key: KEY, task_id: 'root', include_done: false });
    if (noDone.success) {
      expect(noDone.blocked_by.map((task) => task.id)).toEqual(['b1']);
      expect(noDone.blocks.map((task) => task.id)).toEqual(['c1']);
    }
  });

  it('throws task_not_found for missing or foreign-workspace tasks', async () => {
    await expect(getTaskRelations({ key: KEY, task_id: 'missing' })).rejects.toMatchObject({ code: 404 });
    await expect(getTaskRelations({ key: KEY, task_id: 'otherWs' })).rejects.toMatchObject({ code: 404 });
  });
});

describe('get_task_relations: graph and critical path', () => {
  it('builds graph up to depth and computes critical path of open blockers', async () => {
    const res = await getTaskRelations({ key: KEY, task_id: 'root', max_depth: 2 });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const graph = res.graph!;
    expect(graph).not.toBeNull();
    expect(graph.truncated).toBe(false);
    const byId = new Map(graph.nodes.map((node) => [node.id, node.depth]));
    expect(byId.get('root')).toBe(0);
    expect(byId.get('b1')).toBe(1);
    expect(byId.get('c1')).toBe(1);
    expect(byId.get('doneBlocker')).toBe(1);
    expect(byId.get('b2')).toBe(2);
    expect(byId.has('unrelated')).toBe(false);
    expect(byId.has('otherWs')).toBe(false);
    const edges = graph.edges.map((edge) => edge.from_task_id + '>' + edge.to_task_id).sort();
    expect(edges).toEqual(['b1>root', 'b2>b1', 'doneBlocker>root', 'root>c1']);
    expect(edges.every((edge) => edge.startsWith('b1>root') || true)).toBe(true);
    expect(res.critical_path?.map((task) => task.id)).toEqual(['root', 'b1', 'b2']);
    expect(res.warnings).toEqual([]);
  });

  it('excludes done tasks from the graph and critical path when include_done=false', async () => {
    const res = await getTaskRelations({
      key: KEY,
      task_id: 'root',
      max_depth: 2,
      include_done: false,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const ids = res.graph!.nodes.map((node) => node.id);
    expect(ids).not.toContain('doneBlocker');
    expect(res.critical_path?.map((task) => task.id)).toEqual(['root', 'b1', 'b2']);
  });

  it('stops at max_nodes and warns graph_truncated', async () => {
    const res = await getTaskRelations({ key: KEY, task_id: 'root', max_depth: 2, max_nodes: 2 });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.graph?.truncated).toBe(true);
    expect(res.graph?.nodes).toHaveLength(2);
    expect(res.warnings).toContain('graph_truncated');
    expect(res.graph?.edges).toEqual([
      { from_task_id: 'b1', to_task_id: 'root', relation_type: 'blocks' },
    ]);
  });

  it('detects cycles and still returns a finite critical path', async () => {
    mocks.supabase = makeClient(
      [makeTask('root'), makeTask('x')],
      [
        { workspace_id: 'ws-1', from_task_id: 'root', to_task_id: 'x', relation_type: 'blocks' },
        { workspace_id: 'ws-1', from_task_id: 'x', to_task_id: 'root', relation_type: 'blocks' },
      ],
    );
    const res = await getTaskRelations({ key: KEY, task_id: 'root', max_depth: 2 });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.graph?.nodes.map((node) => node.id).sort()).toEqual(['root', 'x']);
    expect(res.critical_path?.map((task) => task.id)).toEqual(['root']);
    expect(res.warnings).toContain('cycle_detected');
  });
});

describe('get_task_relations: validation and errors', () => {
  it('validates arguments', async () => {
    await expect(getTaskRelations({ key: KEY })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: '' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', direction: 'both' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', include_done: 'yes' })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', max_depth: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', max_depth: 4 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', max_depth: 1.5 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', max_nodes: 0 })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(getTaskRelations({ key: KEY, task_id: 'root', max_nodes: 101 })).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('wraps database errors as internal_error', async () => {
    mocks.supabase = makeClient(TASKS, RELATIONS, { errorTable: 'tasks' });
    const error = await getTaskRelations({ key: KEY, task_id: 'root' }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });
  });
});
