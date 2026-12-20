import { describe, expect, it } from 'vitest';
import { launchBoardParams, launchRoute } from '@/lib/launchTarget';

describe('launchBoardParams', () => {
  it('пусто без deep link', () => {
    expect(launchBoardParams(undefined)).toEqual({});
    expect(launchBoardParams(null)).toEqual({});
  });

  it('задача: id задачи, подзадача и вкладка', () => {
    expect(
      launchBoardParams({
        kind: 'task',
        task_id: 'task-1',
        workspace_id: 'ws-1',
        workspace_slug: 'main',
        full_id: 'ONIT-1',
        tab: 'comments',
        subtask_id: 'sub-1',
      }),
    ).toEqual({ open_task_id: 'task-1', subtask_id: 'sub-1', tab: 'comments' });
  });

  it('задача без подзадачи: подзадача не добавляется', () => {
    expect(
      launchBoardParams({
        kind: 'task',
        task_id: 'task-1',
        workspace_id: 'ws-1',
        workspace_slug: 'main',
        full_id: 'ONIT-1',
        tab: 'general',
      }),
    ).toEqual({ open_task_id: 'task-1', tab: 'general' });
  });

  it('доска: только workspace_id (доска задачи выбрана сервером)', () => {
    expect(
      launchBoardParams({ kind: 'flow', workspace_id: 'ws-2', workspace_slug: 'other' }),
    ).toEqual({ workspace_id: 'ws-2' });
  });

  it('календарь и событие не дают параметров доски', () => {
    expect(launchBoardParams({ kind: 'calendar', workspace_id: 'ws-1' })).toEqual({});
    expect(
      launchBoardParams({ kind: 'event', event_id: 'ev-1', workspace_id: 'ws-1' }),
    ).toEqual({});
  });
});

describe('launchRoute', () => {
  it('пусто без deep link и для доски', () => {
    expect(launchRoute(undefined)).toBeNull();
    expect(
      launchRoute({ kind: 'task', task_id: 't', workspace_id: 'w', workspace_slug: 's', full_id: 'f', tab: 'general' }),
    ).toBeNull();
  });

  it('событие календаря: маршрут с event_id', () => {
    expect(launchRoute({ kind: 'event', event_id: 'ev 1', workspace_id: null })).toBe(
      '/calendar?event_id=ev%201',
    );
  });

  it('календарь: маршрут календаря', () => {
    expect(launchRoute({ kind: 'calendar', workspace_id: null })).toBe('/calendar');
  });
});
