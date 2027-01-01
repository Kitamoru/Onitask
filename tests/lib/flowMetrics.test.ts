import { describe, expect, it } from 'vitest';
import { buildFlowMetrics, getSprintTaskStats, type BuildFlowMetricsInput } from '@/lib/server/flowMetrics';

function baseInput(overrides: Partial<BuildFlowMetricsInput> = {}): BuildFlowMetricsInput {
  return {
    workspaceId: 'ws-1',
    tasks: [],
    workers: [],
    reviewBacklogRows: [],
    stuckTaskRows: [],
    orphanBlockerRows: [],
    pendingEscalationRows: [],
    enableCognitiveBudget: true,
    storyPointsConfig: { enabled: true, values: [1, 2, 3, 5, 8] },
    flowConfig: {},
    ...overrides,
  };
}

function task(overrides: Partial<BuildFlowMetricsInput['tasks'][number]> = {}) {
  return {
    id: 't-1',
    workspace_id: 'ws-1',
    column: 'in_progress',
    assigned_to: 'w-1',
    reviewer_id: null,
    cognitive_weight: 1,
    is_inbox: false,
    is_blocked: false,
    needs_human: false,
    moved_to_column_at: null,
    ...overrides,
  };
}

describe('getSprintTaskStats', () => {
  it('returns assigned task ids and done task count for the compact sprint card', () => {
    const tasks = [
      { id: 't-1', sprint_id: 'sp-1', column: 'in_progress' },
      { id: 't-2', sprint_id: 'sp-1', column: 'done' },
      { id: 't-3', sprint_id: 'sp-2', column: 'done' },
      { id: 't-4', sprint_id: null, column: 'backlog' },
    ];
    expect(getSprintTaskStats(tasks, 'sp-1')).toEqual({ taskIds: ['t-1', 't-2'], doneTasks: 1 });
  });

  it('does not count a sprint with no assigned tasks as progress', () => {
    expect(getSprintTaskStats([{ id: 't-1', sprint_id: null, column: 'done' }], 'sp-1')).toEqual({ taskIds: [], doneTasks: 0 });
  });
});

describe('buildFlowMetrics', () => {
  it('counts F-01 assigned and reviewer load for a human worker', () => {
    const result = buildFlowMetrics(baseInput({
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [
        task({ cognitive_weight: 2 }),
        task({ column: 'review', assigned_to: null, reviewer_id: 'w-1', cognitive_weight: 1 }),
        task({ is_inbox: true, cognitive_weight: 3 }),
      ],
    }));

    expect(result.workers[0].cognitive_load).toBe(3);
    expect(result.risk.people).toBe(1);
  });

  it('returns zero F-01 load when the cognitive budget is disabled', () => {
    const result = buildFlowMetrics(baseInput({
      enableCognitiveBudget: false,
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [task({ cognitive_weight: 3 })],
    }));

    expect(result.workers[0].cognitive_load).toBe(0);
    expect(result.risk.people).toBe(0);
  });

  it('returns the normalized evaluation contract and hides SP metrics when disabled', () => {
    const result = buildFlowMetrics(baseInput({
      storyPointsConfig: { enabled: false, values: [1, 2, 3, 5, 8], hours_per_sp: { 1: '2 часа' } },
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [{ ...task({ id: 't-done', column: 'done', moved_to_column_at: new Date().toISOString() }) }],
      enrichmentRows: [{ task_id: 't-done', story_points: 8 }],
    }));

    expect(result.evaluation).toEqual({
      storyPointsEnabled: false,
      cognitiveWeightEnabled: true,
      storyPointValues: [1, 2, 3, 5, 8],
      hoursPerSp: { '1': '2–2 часа' },
    });
    expect(result.workers[0].sp_per_day).toBeUndefined();
    expect(result.workers[0].completed_story_points).toBeUndefined();
  });

  it('keeps SP metrics enabled independently from cognitive load', () => {
    const result = buildFlowMetrics(baseInput({
      enableCognitiveBudget: false,
      storyPointsConfig: { enabled: true, values: [1, 2, 3, 5, 8] },
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [{ ...task({ id: 't-done', column: 'done', moved_to_column_at: new Date().toISOString() }) }],
      enrichmentRows: [{ task_id: 't-done', story_points: 5 }],
    }));

    expect(result.evaluation.storyPointsEnabled).toBe(true);
    expect(result.evaluation.cognitiveWeightEnabled).toBe(false);
    expect(result.workers[0].sp_per_day).toBe(0.4);
    expect(result.workers[0].cognitive_load).toBe(0);
  });

  it('does not emit the removed attention risk score in the read model', () => {
    const result = buildFlowMetrics(baseInput({
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [task({ cognitive_weight: 3 })],
    }));

    expect(result.workers[0]).not.toHaveProperty('attention_risk_score');
    expect(result.workers[0]).not.toHaveProperty('attention_risk_level');
    expect(result.riskBreakdown.people[0]).not.toHaveProperty('attention_risk_score');
    expect(result.riskBreakdown.people[0]).not.toHaveProperty('risk_level');
    expect(result.risk.people).toBe(1);
  });

  it('sums review backlog, stuck tasks, and orphan blockers into processes', () => {
    const result = buildFlowMetrics(baseInput({
      reviewBacklogRows: [{ reviewer_id: 'w-1', reviewer_name: 'Vadim', review_count: 3, workspace_id: 'ws-1' }],
      stuckTaskRows: [{ id: 't-1', title: 'Stuck', column: 'in_progress', assigned_to: null, assignee_name: null, hours_stuck: 80, workspace_id: 'ws-1' }],
      orphanBlockerRows: [{ id: 't-2', title: 'Phantom', column: 'backlog', assigned_to: null, assignee_name: null, hours_blocked: 5, workspace_id: 'ws-1' }],
    }));

    expect(result.risk.processes).toBe(3);
    expect(result.riskBreakdown.processes).toEqual({
      reviewBacklog: expect.any(Array),
      stuck: expect.any(Array),
      orphanBlockers: expect.any(Array),
    });
  });

  it('keeps handoff_chain out of the Processes signal', () => {
    const result = buildFlowMetrics(baseInput({
      stuckTaskRows: [{ id: 't-1', title: 'Stuck', column: 'in_progress', assigned_to: null, assignee_name: null, hours_stuck: 80, workspace_id: 'ws-1' }],
    }));

    expect(result.risk.processes).toBe(1);
    expect(result.riskBreakdown.processes).not.toHaveProperty('handoffChain');
  });

  it('calculates velocity from done task story points inside the window', () => {
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [{ ...task({ id: 't-done', column: 'done', moved_to_column_at: new Date().toISOString() }) }],
      enrichmentRows: [{ task_id: 't-done', story_points: 7 }],
      reworkRows: [{ task_id: 't-done', worker_id: 'w-1', from_column: 'review', to_column: 'in_progress', moved_at: new Date().toISOString() }],
    }));

    expect(result.workers[0].sp_per_day).toBe(0.5);
    expect(result.workers[0].completed_story_points).toBe(7);
    expect(result.workers[0].velocity_window_days).toBe(14);
    expect(result.workers[0].rework_count).toBe(1);
    expect(result.workers[0].rework_rate).toBe(1);
  });

  it('ignores completed tasks outside the velocity window', () => {
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null }],
      tasks: [
        { ...task({ id: 't-old', column: 'done', moved_to_column_at: '2020-01-01T00:00:00.000Z' }) },
      ],
      enrichmentRows: [{ task_id: 't-old', story_points: 7 }],
    }));

    expect(result.workers[0].sp_per_day).toBe(0);
  });

  it('scopes anomaly rows to the requested workspace', () => {
    const result = buildFlowMetrics(baseInput({
      pendingEscalationRows: [
        { id: 't-1', title: 'Local', escalation_reason: null, workspace_id: 'ws-1', assigned_agent: null, hours_pending: 1 },
        { id: 't-2', title: 'Foreign', escalation_reason: null, workspace_id: 'ws-2', assigned_agent: null, hours_pending: 1 },
      ],
    }));

    expect(result.risk.escalations).toBe(1);
    expect(result.riskBreakdown.escalations).toHaveLength(1);
  });

  it('uses the configured velocity window as the agent throughput denominator', () => {
    const now = new Date().toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: [
        task({ id: 't-1', assigned_to: 'a-1', column: 'done', moved_to_column_at: now }),
        task({ id: 't-2', assigned_to: 'a-1', column: 'done', moved_to_column_at: tenDaysAgo }),
      ],
    }));

    expect(result.workers[0].completed_task_count).toBe(2);
    expect(result.workers[0].throughput).toBe(0.1);
    expect(result.workers[0].interpretation_hint).toBe('Мало завершённых задач: 2 за 14 дней (0.1/день)');
  });

  it('excludes agent tasks completed outside the configured window and reports no_tasks', () => {
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: [
        task({ id: 't-old', assigned_to: 'a-1', column: 'done', moved_to_column_at: fifteenDaysAgo }),
      ],
    }));

    expect(result.workers[0].completed_task_count).toBe(0);
    expect(result.workers[0].throughput).toBe(0);
    expect(result.workers[0].interpretation_hint).toBe('Нет задач в работе');
  });

  it('reports stopped for a low-throughput agent with pending escalation', () => {
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: [
        task({ id: 't-esc', assigned_to: 'a-1', column: 'in_progress', needs_human: true }),
      ],
    }));

    expect(result.workers[0].pending_escalations).toBe(1);
    expect(result.workers[0].interpretation_hint).toBe('Агент остановился: есть эскалации (1). Разблокируй задачи');
  });

  it('reports attention for pending escalation with normal throughput', () => {
    const now = new Date().toISOString();
    const done = Array.from({ length: 5 }, (_, i) =>
      task({ id: 't-' + i, assigned_to: 'a-1', column: 'done', moved_to_column_at: now }),
    );
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 7,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: [...done, task({ id: 't-esc', assigned_to: 'a-1', column: 'in_progress', needs_human: true })],
    }));

    expect(result.workers[0].throughput).toBe(0.7);
    expect(result.workers[0].interpretation_hint).toBe('Агенту нужны решения: эскалаций — 1');
  });

  it('reports stable for high throughput without escalations and low rework', () => {
    const now = new Date().toISOString();
    const done = Array.from({ length: 11 }, (_, i) =>
      task({ id: 't-' + i, assigned_to: 'a-1', column: 'done', moved_to_column_at: now }),
    );
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 7,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: done,
    }));

    expect(result.workers[0].throughput).toBe(1.6);
    expect(result.workers[0].interpretation_hint).toBe('Агент работает стабильно');
  });

  it('reports attention for high rework rate with a large enough sample', () => {
    const now = new Date().toISOString();
    const done = Array.from({ length: 3 }, (_, i) =>
      task({ id: 't-' + i, assigned_to: 'a-1', column: 'done', moved_to_column_at: now }),
    );
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 7,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: done,
      reworkRows: [{ task_id: 't-0', worker_id: 'a-1', from_column: 'review', to_column: 'in_progress', moved_at: now }],
    }));

    expect(result.workers[0].rework_count).toBe(1);
    expect(result.workers[0].interpretation_hint).toBe('Много возвратов с ревью: 33% (1 из 3)');
  });

  it('warns when an agent has active tasks but no completions in the window', () => {
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null }],
      tasks: [task({ id: 't-work', assigned_to: 'a-1', column: 'in_progress' })],
    }));

    expect(result.workers[0].interpretation_hint).toBe('Есть активные задачи, но за 14 дней нет завершённых — проверь, не застряли ли');
  });

  it('clamps human rework_rate to 1 when returns exceed completed tasks in the window', () => {
    const now = new Date().toISOString();
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null, source_id: 'p-1' }],
      tasks: [task({ id: 't-done', assigned_to: 'w-1', column: 'done', moved_to_column_at: now })],
      reworkRows: [
        { task_id: 't-done', worker_id: 'w-1', from_column: 'review', to_column: 'in_progress', moved_at: now },
        { task_id: 't-other', worker_id: 'w-1', from_column: 'review', to_column: 'in_progress', moved_at: now },
      ],
    }));

    expect(result.workers[0].rework_count).toBe(2);
    expect(result.workers[0].completed_task_count).toBe(1);
    expect(result.workers[0].rework_rate).toBe(1);
  });

  it('keeps human rework_rate at 0 when there are no completed tasks in the window', () => {
    const now = new Date().toISOString();
    const result = buildFlowMetrics(baseInput({
      velocityWindowDays: 14,
      workers: [{ id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null, source_id: 'p-1' }],
      tasks: [task({ id: 't-active', assigned_to: 'w-1', column: 'in_progress' })],
      reworkRows: [
        { task_id: 't-active', worker_id: 'w-1', from_column: 'review', to_column: 'in_progress', moved_at: now },
      ],
    }));

    expect(result.workers[0].rework_count).toBe(1);
    expect(result.workers[0].completed_task_count).toBe(0);
    expect(result.workers[0].rework_rate).toBe(0);
  });

  it('passes the user status through for humans and clears it for agents', () => {
    const result = buildFlowMetrics(baseInput({
      workers: [
        { id: 'w-1', workspace_id: 'ws-1', type: 'human', display_name: 'Vadim', role: 'member', role_title: null, source_id: 'p-1', user_status: 'vacation' },
        { id: 'w-2', workspace_id: 'ws-1', type: 'human', display_name: 'Anna', role: 'member', role_title: null, source_id: 'p-2' },
        { id: 'a-1', workspace_id: 'ws-1', type: 'agent', display_name: 'Bot', role: null, role_title: null, user_status: 'vacation' },
      ],
    }));

    expect(result.workers[0].user_status).toBe('vacation');
    expect(result.workers[1].user_status).toBeNull();
    // У агентов статуса нет, даже если он случайно пришёл в данных.
    expect(result.workers[2].user_status).toBeNull();
  });
});
