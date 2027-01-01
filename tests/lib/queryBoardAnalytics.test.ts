import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLoad = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/server/reporting/loadBoardAnalytics', () => ({
  loadBoardAnalytics: mockLoad,
}));

import { queryBoardAnalytics } from '../../lib/domain/agent/queryBoardAnalytics';
import { DomainError, invalidParams } from '../../lib/shared/errors';

const KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'hash',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: null,
  keyOwnerRole: null,
};

const SAMPLE = {
  workspace_id: 'ws-1',
  generated_at: '2027-01-01T00:00:00.000Z',
  timezone: 'UTC' as const,
  data_as_of: '2027-01-01T00:00:00.000Z',
  period: {
    type: 'last_7_days' as const,
    from: '2026-12-26T00:00:00.000Z',
    to: '2027-01-02T00:00:00.000Z',
    label: 'Последние 7 дней (UTC)',
    sprint_id: null,
  },
  comparison_period: null,
  metrics: { wip: { value: 2, unit: 'tasks' as const } },
  comparison: null,
  groups: null,
  warnings: [],
  definitions: { wip: 'Задачи в колонке in_progress' },
};

async function expectInvalid(params: Record<string, unknown>) {
  await expect(
    queryBoardAnalytics({ key: KEY, agentName: 'Agent', metrics: ['wip'], ...params } as never),
  ).rejects.toMatchObject({ type: 'invalid_params', code: 400 });
}

describe('query_board_analytics domain tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoad.mockResolvedValue(SAMPLE);
  });

  it('validates metrics and passes valid arguments to the analytics layer', async () => {
    const res = await queryBoardAnalytics({
      key: KEY,
      agentName: 'Agent',
      metrics: ['wip'],
      period: { type: 'last_7_days' },
      compare: 'previous_period',
      filters: { assignee_ids: ['w1'], include_inbox: true },
      group_by: 'column',
      limit: 10,
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.metrics.wip.value).toBe(2);
      expect(res.workspace_id).toBe('ws-1');
    }
    expect(mockLoad).toHaveBeenCalledTimes(1);
    const call = mockLoad.mock.calls[0][0];
    expect(call).toMatchObject({
      workspaceId: 'ws-1',
      metrics: ['wip'],
      compare: 'previous_period',
      filters: { assignee_ids: ['w1'], include_inbox: true },
      group_by: 'column',
      limit: 10,
    });
    expect(call.period).toMatchObject({ type: 'last_7_days' });
  });

  it('omits optional arguments when not provided', async () => {
    await queryBoardAnalytics({ key: KEY, agentName: 'Agent', metrics: ['wip', 'overdue'] });
    const call = mockLoad.mock.calls[0][0];
    expect(call).toMatchObject({
      workspaceId: 'ws-1',
      metrics: ['wip', 'overdue'],
      compare: null,
      group_by: null,
      limit: undefined,
    });
    expect(call.period).toBeUndefined();
    expect(call.filters).toBeUndefined();
  });

  it('rejects invalid metrics', async () => {
    await expectInvalid({ metrics: [] });
    await expectInvalid({ metrics: 'wip' });
    await expectInvalid({ metrics: ['unknown_metric'] });
    await expectInvalid({ metrics: Array.from({ length: 20 }, () => 'wip') });
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it('rejects invalid period, compare, group_by and limit', async () => {
    await expectInvalid({ period: { type: 'nope' } });
    await expectInvalid({ period: { type: 'custom', from: '2027-01-01' } });
    await expectInvalid({ period: { type: 'last_7_days', extra: true } });
    await expectInvalid({ compare: 'previous_year' });
    await expectInvalid({ group_by: 'owner' });
    await expectInvalid({ limit: 0 });
    await expectInvalid({ limit: 51 });
    await expectInvalid({ limit: 1.5 });
    await expectInvalid({ limit: '10' });
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it('rejects invalid filters', async () => {
    await expectInvalid({ filters: 'w1' });
    await expectInvalid({ filters: { unknown: true } });
    await expectInvalid({ filters: { assignee_ids: 'w1' } });
    await expectInvalid({ filters: { assignee_ids: Array.from({ length: 51 }, () => 'w') } });
    await expectInvalid({ filters: { tags: Array.from({ length: 21 }, () => 'tag') } });
    await expectInvalid({ filters: { priorities: ['urgent'] } });
    await expectInvalid({ filters: { sprint_id: '' } });
    await expectInvalid({ filters: { include_inbox: 'yes' } });
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it('rethrows invalid_params from the analytics layer and wraps unexpected errors', async () => {
    mockLoad.mockRejectedValueOnce(invalidParams('period: no active sprint.'));
    await expect(
      queryBoardAnalytics({ key: KEY, agentName: 'Agent', metrics: ['wip'], period: { type: 'current_sprint' } }),
    ).rejects.toMatchObject({ type: 'invalid_params', message: 'period: no active sprint.' });

    mockLoad.mockRejectedValueOnce(new Error('db down'));
    const error = await queryBoardAnalytics({ key: KEY, agentName: 'Agent', metrics: ['wip'] }).catch((err) => err);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 500, type: 'internal_error' });
  });
});
