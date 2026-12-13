import { describe, expect, it } from 'vitest';
import {
  buildAttentionViewerScope,
  filterRelevantAttentionItems,
  isAttentionItemRelevant,
  type AttentionTaskInfo,
} from '@/lib/server/attentionRelevance';

/**
 * Правила релевантности сигналов «Требует внимания».
 *
 * Пункт показывается только тому, кому он относится: постановщику задачи,
 * её исполнителю/ревьюеру либо владельцу/администратору доски. Без этого
 * пользователь видит чужие сигналы (доска BLTV).
 */

const ME = 'worker-me';
const OTHER = 'worker-other';
const ADMIN = 'worker-admin';

const scope = buildAttentionViewerScope([
  { id: ME, workspace_id: 'ws-1', type: 'human', role: 'member', source_id: 'profile-1' },
  { id: ADMIN, workspace_id: 'ws-2', type: 'human', role: 'admin', source_id: 'profile-1' },
]);

const tasks: Record<string, AttentionTaskInfo> = {
  't-mine': { workspace_id: 'ws-1', created_by: ME, assigned_to: 'w-agent', reviewer_id: null },
  't-assigned': { workspace_id: 'ws-1', created_by: 'w-agent', assigned_to: ME, reviewer_id: null },
  't-review': { workspace_id: 'ws-1', created_by: 'w-agent', assigned_to: 'w-agent', reviewer_id: ME },
  't-foreign': { workspace_id: 'ws-1', created_by: OTHER, assigned_to: OTHER, reviewer_id: OTHER },
};

interface TestItem {
  id?: string;
  kind: string;
  ref_id: string;
  task_id: string | null;
  workspace_id: string;
}

function item(overrides: Partial<TestItem> = {}): TestItem {
  return {
    kind: 'failed',
    ref_id: 'run-1',
    task_id: 't-foreign',
    workspace_id: 'ws-1',
    ...overrides,
  };
}

describe('buildAttentionViewerScope', () => {
  it('собирает мои worker id по доскам и доски с правами админа', () => {
    expect(scope.workerIdsByWorkspace.get('ws-1')?.has(ME)).toBe(true);
    expect(scope.workerIdsByWorkspace.get('ws-2')?.has(ADMIN)).toBe(true);
    expect(scope.adminWorkspaceIds.has('ws-2')).toBe(true);
    expect(scope.adminWorkspaceIds.has('ws-1')).toBe(false);
  });
});

describe('isAttentionItemRelevant', () => {
  it('вижу сигнал по задаче, которую поставил', () => {
    expect(isAttentionItemRelevant(item({ task_id: 't-mine' }), scope, tasks)).toBe(true);
  });

  it('вижу сигнал по задаче, где я исполнитель', () => {
    expect(isAttentionItemRelevant(item({ task_id: 't-assigned' }), scope, tasks)).toBe(true);
  });

  it('вижу сигнал по задаче, где я ревьюер', () => {
    expect(isAttentionItemRelevant(item({ task_id: 't-review' }), scope, tasks)).toBe(true);
  });

  it('чужой сигнал не вижу — я не создатель, не исполнитель и не ревьюер', () => {
    expect(isAttentionItemRelevant(item({ task_id: 't-foreign' }), scope, tasks)).toBe(false);
  });

  it('владелец/админ доски видит всё, включая чужие задачи', () => {
    expect(
      isAttentionItemRelevant(item({ task_id: 't-foreign', workspace_id: 'ws-2' }), scope, tasks),
    ).toBe(true);
  });

  it('перегрузка — сигнал про участника: её вижу только я сам', () => {
    expect(
      isAttentionItemRelevant(
        { kind: 'overload', ref_id: ME, task_id: null, workspace_id: 'ws-1' },
        scope,
        tasks,
      ),
    ).toBe(true);
    expect(
      isAttentionItemRelevant(
        { kind: 'overload', ref_id: OTHER, task_id: null, workspace_id: 'ws-1' },
        scope,
        tasks,
      ),
    ).toBe(false);
  });

  it('пункт без задачи (агент не справился по удалённой задаче) виден только админу', () => {
    expect(isAttentionItemRelevant(item({ task_id: null }), scope, tasks)).toBe(false);
  });
});

describe('filterRelevantAttentionItems', () => {
  it('оставляет только свои пункты', () => {
    const items: TestItem[] = [
      item({ id: 'failed:run-1', task_id: 't-mine' }),
      item({ id: 'failed:run-2', task_id: 't-foreign' }),
      { id: 'review:t-review', kind: 'review', ref_id: 't-review', task_id: 't-review', workspace_id: 'ws-1' },
    ];
    const filtered = filterRelevantAttentionItems(items, scope, tasks);
    expect(filtered.map((row) => row.id)).toEqual(['failed:run-1', 'review:t-review']);
  });
});
