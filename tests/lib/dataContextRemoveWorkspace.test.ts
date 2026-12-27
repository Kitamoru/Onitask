import { describe, expect, it } from 'vitest';
import { dataReducer } from '@/contexts/DataContext';

type State = Parameters<typeof dataReducer>[0];
type Action = Parameters<typeof dataReducer>[1];

function workspace(id: string) {
  return {
    id,
    name: `Доска ${id}`,
    slug: id,
    task_prefix: 'TST',
    owner_id: '',
    plan: 'free',
    story_points_enabled: false,
    cognitive_budget_enabled: false,
    telegram_chat_id: null,
    linked_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function baseState(activeWorkspaceId: string | null): State {
  return {
    tasks: { items: [{ id: 't1' }], lastUpdated: 1 },
    metrics: { data: { totalTasks: 1 }, lastUpdated: 1 },
    workspaces: { items: [workspace('w1'), workspace('w2')], lastUpdated: 1 },
    workers: { items: [], lastUpdated: null },
    activeWorkspaceId,
    _firstLoadDone: true,
  } as unknown as State;
}

describe('dataReducer REMOVE_WORKSPACE', () => {
  it('удаляет активную доску, сбрасывает activeWorkspaceId и данные доски', () => {
    const state = baseState('w1');
    const next = dataReducer(state, { type: 'REMOVE_WORKSPACE', payload: 'w1' } as Action);

    expect(next.workspaces.items.map((w) => w.id)).toEqual(['w2']);
    expect(next.activeWorkspaceId).toBeNull();
    expect(next.tasks.items).toEqual([]);
    expect(next.metrics.data).toBeNull();
  });

  it('удаление неактивной доски не трогает activeWorkspaceId и данные текущей', () => {
    const state = baseState('w2');
    const next = dataReducer(state, { type: 'REMOVE_WORKSPACE', payload: 'w1' } as Action);

    expect(next.workspaces.items.map((w) => w.id)).toEqual(['w2']);
    expect(next.activeWorkspaceId).toBe('w2');
    expect(next.tasks.items).toHaveLength(1);
    expect(next.metrics.data).toEqual({ totalTasks: 1 });
  });
});
