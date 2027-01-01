import { describe, expect, it } from 'vitest';
import {
  deriveAgentStatus,
  formatDaysRu,
  resolveAgentWindowDays,
  type AgentStatusInput,
} from '@/lib/agentStatus';

function input(overrides: Partial<AgentStatusInput> = {}): AgentStatusInput {
  return {
    completedTasks: 0,
    windowDays: 14,
    throughput: 0,
    reworkCount: 0,
    reworkRate: 0,
    pendingEscalations: 0,
    activeTasks: 0,
    ...overrides,
  };
}

describe('agentStatus helpers', () => {
  it('resolves window days with a sane fallback', () => {
    expect(resolveAgentWindowDays(undefined)).toBe(14);
    expect(resolveAgentWindowDays(null)).toBe(14);
    expect(resolveAgentWindowDays(7)).toBe(7);
    expect(resolveAgentWindowDays(0)).toBe(1);
  });

  it('pluralizes days in Russian', () => {
    expect(formatDaysRu(1)).toBe('1 день');
    expect(formatDaysRu(2)).toBe('2 дня');
    expect(formatDaysRu(5)).toBe('5 дней');
    expect(formatDaysRu(11)).toBe('11 дней');
    expect(formatDaysRu(14)).toBe('14 дней');
    expect(formatDaysRu(21)).toBe('21 день');
    expect(formatDaysRu(22)).toBe('22 дня');
  });
});

describe('deriveAgentStatus', () => {
  it('returns no_tasks when there are no tasks and no escalations', () => {
    expect(deriveAgentStatus(input())).toEqual({
      code: 'no_tasks',
      hint: 'Нет задач в работе',
    });
  });

  it('returns stopped for low throughput with pending escalations', () => {
    const res = deriveAgentStatus(input({
      windowDays: 14,
      throughput: 0.2,
      pendingEscalations: 2,
      activeTasks: 2,
    }));
    expect(res.code).toBe('stopped');
    expect(res.hint).toContain('эскалации (2)');
    expect(res.hint).toContain('Разблокируй задачи');
  });

  it('returns attention with only the actual escalation reason', () => {
    const res = deriveAgentStatus(input({
      completedTasks: 5,
      throughput: 0.8,
      pendingEscalations: 1,
      activeTasks: 1,
    }));
    expect(res).toEqual({
      code: 'attention',
      hint: 'Агенту нужны решения: эскалаций — 1',
    });
  });

  it('returns attention for high rework rate with enough completed tasks', () => {
    const res = deriveAgentStatus(input({
      completedTasks: 10,
      throughput: 0.7,
      reworkCount: 2,
      reworkRate: 0.2,
    }));
    expect(res).toEqual({
      code: 'attention',
      hint: 'Много возвратов с ревью: 20% (2 из 10)',
    });
  });

  it('mentions both escalation and rework reasons when both apply', () => {
    const res = deriveAgentStatus(input({
      completedTasks: 5,
      throughput: 0.8,
      reworkCount: 2,
      reworkRate: 0.4,
      pendingEscalations: 1,
    }));
    expect(res.code).toBe('attention');
    expect(res.hint).toContain('эскалаций — 1');
    expect(res.hint).toContain('возвратов с ревью — 40% (2 из 5)');
  });

  it('does not flag rework on a too-small sample', () => {
    const res = deriveAgentStatus(input({
      completedTasks: 2,
      throughput: 0.1,
      reworkCount: 1,
      reworkRate: 0.5,
    }));
    expect(res).toEqual({
      code: 'low_activity',
      hint: 'Мало завершённых задач: 2 за 14 дней (0.1/день)',
    });
  });

  it('returns stable for high throughput, low rework and no escalations', () => {
    const res = deriveAgentStatus(input({
      completedTasks: 21,
      throughput: 1.5,
      reworkCount: 2,
      reworkRate: 0.1,
    }));
    expect(res).toEqual({ code: 'stable', hint: 'Агент работает стабильно' });
  });

  it('warns when active tasks exist but nothing was completed in the window', () => {
    const res = deriveAgentStatus(input({
      activeTasks: 2,
      throughput: 0,
    }));
    expect(res).toEqual({
      code: 'low_activity',
      hint: 'Есть активные задачи, но за 14 дней нет завершённых — проверь, не застряли ли',
    });
  });

  it('returns normal for mid throughput without problems', () => {
    const res = deriveAgentStatus(input({
      completedTasks: 10,
      throughput: 0.7,
      reworkRate: 0.1,
      activeTasks: 1,
    }));
    expect(res).toEqual({ code: 'normal', hint: 'Агент работает в обычном режиме' });
  });

  it('never mentions escalations when there are none', () => {
    const variants: AgentStatusInput[] = [
      input(),
      input({ completedTasks: 2, throughput: 0.1 }),
      input({ completedTasks: 2, throughput: 0.1, activeTasks: 1 }),
      input({ completedTasks: 10, throughput: 0.7, reworkRate: 0.1 }),
      input({ completedTasks: 10, throughput: 0.7, reworkCount: 2, reworkRate: 0.2 }),
      input({ completedTasks: 21, throughput: 1.5, reworkRate: 0.1 }),
    ];
    for (const variant of variants) {
      const res = deriveAgentStatus(variant);
      expect(res.hint.toLowerCase()).not.toContain('эскалаци');
    }
  });
});
