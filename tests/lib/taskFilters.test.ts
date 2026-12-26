import { describe, it, expect } from 'vitest';
import {
  countActiveFilters,
  hasActiveFilters,
  matchesTaskFilters,
  mergeTaskFilters,
  parseTaskFilters,
  type TaskFilters,
} from '@core/taskFilters';

const USER = '11111111-1111-4111-8111-111111111111';
const SPRINT = '22222222-2222-4222-8222-222222222222';

describe('parseTaskFilters', () => {
  it('пустое значение — неактивные фильтры', () => {
    expect(parseTaskFilters(undefined)).toEqual({ ok: true, filters: {}, active: false });
    expect(parseTaskFilters({})).toEqual({ ok: true, filters: {}, active: false });
  });

  it('нормализует валидные фильтры', () => {
    const res = parseTaskFilters({
      assignee_ids: [USER.toUpperCase(), USER],
      columns: ['backlog', 'in_progress'],
      priorities: ['high'],
      tags: ['срочно', ' бекенд '],
      tags_mode: 'all',
      deadline_state: 'overdue',
      deadline_from: '2026-12-01T00:00:00Z',
      deadline_to: '2026-12-31T23:59:59Z',
      sprint_id: SPRINT,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.filters.assignee_ids).toEqual([USER]);
      expect(res.filters.tags).toEqual(['срочно', 'бекенд']);
      expect(res.filters.tags_mode).toBe('all');
      expect(res.active).toBe(true);
    }
  });

  it('отклоняет неверные типы и значения', () => {
    expect(parseTaskFilters([]).ok).toBe(false);
    expect(parseTaskFilters({ assignee_ids: ['not-uuid'] }).ok).toBe(false);
    expect(parseTaskFilters({ columns: ['archive'] }).ok).toBe(false);
    expect(parseTaskFilters({ priorities: ['urgent'] }).ok).toBe(false);
    expect(parseTaskFilters({ deadline_state: 'tomorrow' }).ok).toBe(false);
    expect(parseTaskFilters({ tags_mode: 'some' }).ok).toBe(false);
    expect(parseTaskFilters({ unassigned: 'yes' }).ok).toBe(false);
    expect(parseTaskFilters({ deadline_from: 'not-date' }).ok).toBe(false);
    expect(
      parseTaskFilters({ deadline_from: '2026-12-31', deadline_to: '2026-12-01' }).ok,
    ).toBe(false);
    expect(parseTaskFilters({ sprint_id: 'bad' }).ok).toBe(false);
  });
});

describe('hasActiveFilters / countActiveFilters', () => {
  it('пустые массивы не считаются активными', () => {
    expect(hasActiveFilters({ assignee_ids: [], tags: [], columns: [] })).toBe(false);
    expect(countActiveFilters({ assignee_ids: [], tags: [], columns: [] })).toBe(0);
  });

  it('считает группы фильтров', () => {
    const f: TaskFilters = {
      assignee_ids: [USER],
      columns: ['backlog'],
      tags: ['x'],
      deadline_state: 'overdue',
      sprint_id: SPRINT,
    };
    expect(hasActiveFilters(f)).toBe(true);
    expect(countActiveFilters(f)).toBe(5);
  });
});

describe('matchesTaskFilters — та же семантика, что SQL 190', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const base = {
    assigned_to: USER,
    column: 'in_progress',
    priority: 'high',
    tags: ['срочно', 'бекенд'],
    deadline: '2026-12-20T10:00:00Z',
    sprint_id: SPRINT,
  };

  it('просроченные: дедлайн в прошлом и задача не done', () => {
    expect(matchesTaskFilters(base, { deadline_state: 'overdue' }, now)).toBe(true);
    expect(
      matchesTaskFilters({ ...base, column: 'done' }, { deadline_state: 'overdue' }, now),
    ).toBe(false);
    expect(
      matchesTaskFilters({ ...base, deadline: null }, { deadline_state: 'overdue' }, now),
    ).toBe(false);
  });

  it('today / week / none / from-to', () => {
    expect(
      matchesTaskFilters(
        { ...base, deadline: '2026-12-26T09:00:00Z' },
        { deadline_state: 'today' },
        now,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilters(
        { ...base, deadline: '2026-12-31T09:00:00Z' },
        { deadline_state: 'week' },
        now,
      ),
    ).toBe(true);
    expect(matchesTaskFilters({ ...base, deadline: null }, { deadline_state: 'none' }, now)).toBe(true);
    expect(
      matchesTaskFilters(
        base,
        { deadline_from: '2026-12-01T00:00:00Z', deadline_to: '2026-12-25T00:00:00Z' },
        now,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilters(base, { deadline_to: '2026-12-01T00:00:00Z' }, now),
    ).toBe(false);
  });

  it('исполнитель / unassigned / колонка / приоритет / спринт', () => {
    expect(matchesTaskFilters(base, { assignee_ids: [USER] }, now)).toBe(true);
    expect(matchesTaskFilters(base, { assignee_ids: ['33333333-3333-4333-8333-333333333333'] }, now)).toBe(false);
    expect(matchesTaskFilters({ ...base, assigned_to: null }, { unassigned: true }, now)).toBe(true);
    expect(matchesTaskFilters(base, { unassigned: true }, now)).toBe(false);
    expect(matchesTaskFilters(base, { columns: ['done'] }, now)).toBe(false);
    expect(matchesTaskFilters(base, { priorities: ['low'] }, now)).toBe(false);
    expect(matchesTaskFilters(base, { sprint_id: SPRINT }, now)).toBe(true);
    expect(matchesTaskFilters(base, { sprint_id: '44444444-4444-4444-8444-444444444444' }, now)).toBe(false);
  });

  it('теги: any и all', () => {
    expect(matchesTaskFilters(base, { tags: ['бекенд'] }, now)).toBe(true);
    expect(matchesTaskFilters(base, { tags: ['срочно', 'дизайн'], tags_mode: 'any' }, now)).toBe(true);
    expect(matchesTaskFilters(base, { tags: ['срочно', 'дизайн'], tags_mode: 'all' }, now)).toBe(false);
    expect(matchesTaskFilters(base, { tags: ['срочно', 'бекенд'], tags_mode: 'all' }, now)).toBe(true);
  });
});

describe('involved_worker_ids и mergeTaskFilters (192)', () => {
  const ID_A = '11111111-1111-4111-8111-111111111111';
  const ID_B = '22222222-2222-4222-8222-222222222222';
  const OTHER = '33333333-3333-4333-8333-333333333333';
  const now = new Date('2026-12-26T12:00:00Z');
  const task = {
    assigned_to: ID_A,
    created_by: ID_B,
    reviewer_id: OTHER,
    handoff_to: null as string | null,
    column: 'in_progress',
    priority: 'medium',
    tags: [],
    deadline: null,
    sprint_id: null,
  };

  it('parseTaskFilters принимает involved_worker_ids', () => {
    const res = parseTaskFilters({ involved_worker_ids: [ID_A.toUpperCase()] });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.filters.involved_worker_ids).toEqual([ID_A]);
    expect(parseTaskFilters({ involved_worker_ids: ['bad'] }).ok).toBe(false);
  });

  it('matchesTaskFilters: любая из ролей (исполнитель/постановщик/проверяющий/handoff)', () => {
    expect(matchesTaskFilters(task, { involved_worker_ids: [ID_A] }, now)).toBe(true);
    expect(matchesTaskFilters(task, { involved_worker_ids: [ID_B] }, now)).toBe(true);
    expect(matchesTaskFilters(task, { involved_worker_ids: [OTHER] }, now)).toBe(true);
    expect(matchesTaskFilters(task, { involved_worker_ids: [ID_A, ID_B] }, now)).toBe(true);
    expect(matchesTaskFilters(task, { involved_worker_ids: [] }, now)).toBe(true);
    expect(
      matchesTaskFilters(task, { involved_worker_ids: ['44444444-4444-4444-8444-444444444444'] }, now),
    ).toBe(false);
  });

  it('mergeTaskFilters объединяет массивы и чистит пустые ключи', () => {
    const merged = mergeTaskFilters(
      { involved_worker_ids: [ID_A], columns: ['backlog'] },
      { involved_worker_ids: [ID_A, ID_B], deadline_state: 'overdue' },
    );
    expect(merged).toEqual({
      involved_worker_ids: [ID_A, ID_B],
      columns: ['backlog'],
      deadline_state: 'overdue',
    });
    expect(mergeTaskFilters({}, { tags: [], unassigned: false })).toEqual({});
  });
});
