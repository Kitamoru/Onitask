// Намерение открыть задачу между «Столом» и Flow Board.
//
// Тесты ВЫПОЛНЯЮТ код стора (AGENTS.md §5): intent переживает клиентский
// переход, забирается один раз и будит уже смонтированный Flow Board.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearTaskOpenIntent,
  consumeTaskOpenIntent,
  isLaunchTaskConsumed,
  isLaunchWorkspaceConsumed,
  markLaunchTaskConsumed,
  markLaunchWorkspaceConsumed,
  requestTaskOpen,
  subscribeTaskOpenIntent,
} from '../../src/lib/taskOpenIntent';

beforeEach(() => {
  clearTaskOpenIntent();
});

describe('taskOpenIntent', () => {
  it('намерение переживает переход и забирается один раз', () => {
    requestTaskOpen({ taskId: 'task-1', tab: 'comments' });

    expect(consumeTaskOpenIntent()).toEqual({ taskId: 'task-1', tab: 'comments' });
    expect(consumeTaskOpenIntent()).toBeNull();
  });

  it('повторный запрос перезаписывает предыдущее намерение', () => {
    requestTaskOpen({ taskId: 'first' });
    requestTaskOpen({ taskId: 'second', tab: 'general' });

    expect(consumeTaskOpenIntent()).toEqual({ taskId: 'second', tab: 'general' });
  });

  it('подписчик будится и может сразу забрать намерение (Flow Board уже открыт)', () => {
    const received: string[] = [];
    const unsubscribe = subscribeTaskOpenIntent(() => {
      const intent = consumeTaskOpenIntent();
      if (intent) received.push(intent.taskId);
    });

    requestTaskOpen({ taskId: 'task-2' });
    requestTaskOpen({ taskId: 'task-3' });

    expect(received).toEqual(['task-2', 'task-3']);
    expect(consumeTaskOpenIntent()).toBeNull();
    unsubscribe();
  });

  it('после отписки слушатель больше не вызывается', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTaskOpenIntent(listener);
    unsubscribe();

    requestTaskOpen({ taskId: 'task-4' });

    expect(listener).not.toHaveBeenCalled();
  });

  it('задача и доска из launch_context применяются один раз на документ', () => {
    expect(isLaunchTaskConsumed('launch-task')).toBe(false);
    expect(isLaunchWorkspaceConsumed()).toBe(false);

    markLaunchTaskConsumed('launch-task');
    markLaunchWorkspaceConsumed();

    expect(isLaunchTaskConsumed('launch-task')).toBe(true);
    expect(isLaunchWorkspaceConsumed()).toBe(true);

    clearTaskOpenIntent();
    expect(isLaunchTaskConsumed('launch-task')).toBe(false);
    expect(isLaunchWorkspaceConsumed()).toBe(false);
  });
});
