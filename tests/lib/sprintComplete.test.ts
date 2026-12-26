import { describe, it, expect } from 'vitest';
import { canManageSprints, parseCompleteSprintBody } from '@core/sprintComplete';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const TARGET = '33333333-3333-4333-8333-333333333333';

const NEXT = { name: 'Следующий', start_date: '2027-01-01', end_date: '2027-01-07' };

describe('canManageSprints (AC-06-3)', () => {
  it('завершать спринт могут только owner/admin', () => {
    expect(canManageSprints('owner')).toBe(true);
    expect(canManageSprints('admin')).toBe(true);
    expect(canManageSprints('member')).toBe(false);
    expect(canManageSprints('viewer')).toBe(false);
    expect(canManageSprints(null)).toBe(false);
  });
});

describe('parseCompleteSprintBody', () => {
  it('принимает задачи во все три действия', () => {
    const res = parseCompleteSprintBody({
      resolutions: [
        { task_id: T1, action: 'next_sprint' },
        { task_id: T2, action: 'backlog' },
      ],
      next_sprint: NEXT,
    });
    expect(res).toEqual({
      ok: true,
      resolutions: [
        { task_id: T1, action: 'next_sprint' },
        { task_id: T2, action: 'backlog' },
      ],
      nextSprint: { name: 'Следующий', start_date: '2027-01-01', end_date: '2027-01-07' },
    });
  });

  it('передаёт название и цель следующего спринта', () => {
    const res = parseCompleteSprintBody({
      resolutions: [{ task_id: T1, action: 'next_sprint' }],
      next_sprint: { ...NEXT, name: '  Спринт 12 ', goal: '  Запустить релиз ' },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nextSprint).toEqual({
        name: 'Спринт 12',
        start_date: '2027-01-01',
        end_date: '2027-01-07',
        goal: 'Запустить релиз',
      });
    }
  });

  it('существующий целевой спринт не требует next_sprint', () => {
    const res = parseCompleteSprintBody({
      resolutions: [{ task_id: T1, action: 'next_sprint', target_sprint_id: TARGET }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resolutions[0].target_sprint_id).toBe(TARGET);
      expect(res.nextSprint).toBeNull();
    }
  });

  it('пустой список resolutions допустим (все задачи выполнены)', () => {
    expect(parseCompleteSprintBody({ resolutions: [] })).toEqual({
      ok: true,
      resolutions: [],
      nextSprint: null,
    });
  });

  it('отклоняет не-массив, битый UUID, недопустимое действие и дубли', () => {
    expect(parseCompleteSprintBody({}).ok).toBe(false);
    expect(parseCompleteSprintBody({ resolutions: [{ task_id: 'x', action: 'backlog' }] }).ok).toBe(false);
    expect(parseCompleteSprintBody({ resolutions: [{ task_id: T1, action: 'archive' }] }).ok).toBe(false);
    expect(
      parseCompleteSprintBody({
        resolutions: [
          { task_id: T1, action: 'backlog' },
          { task_id: T1, action: 'delete' },
        ],
      }).ok,
    ).toBe(false);
  });

  it('next_sprint без target требует next_sprint в теле', () => {
    const res = parseCompleteSprintBody({
      resolutions: [{ task_id: T1, action: 'next_sprint' }],
    });
    expect(res.ok).toBe(false);
  });

  it('next_sprint передан, но не используется — ошибка (не создаём пустой спринт)', () => {
    const res = parseCompleteSprintBody({
      resolutions: [{ task_id: T1, action: 'backlog' }],
      next_sprint: NEXT,
    });
    expect(res.ok).toBe(false);
  });

  it('проверяет формат дат и их порядок', () => {
    const bad = parseCompleteSprintBody({
      resolutions: [{ task_id: T1, action: 'next_sprint' }],
      next_sprint: { ...NEXT, start_date: '01.01.2027' },
    });
    expect(bad.ok).toBe(false);
    const order = parseCompleteSprintBody({
      resolutions: [{ task_id: T1, action: 'next_sprint' }],
      next_sprint: { ...NEXT, start_date: '2027-01-08', end_date: '2027-01-01' },
    });
    expect(order.ok).toBe(false);
  });
});
