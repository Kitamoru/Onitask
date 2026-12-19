// Простановка актора перемещения (HIST-ACTOR).
//
// Тест выполняет настоящий код хелпера (lib/shared/taskMoveActor.ts) против
// фейкового клиента и проверяет, ЧТО уходит в БД: payload UPDATE и три
// фильтра. Это поведенческая проверка, а не grep по исходнику (AGENTS.md §5).
//
// Что здесь закрывается: без проставки moved_by лента активности подписывает
// ВСЕ перемещения как «Система», а метрика worker_switch_metrics (attention_
// risk_pulse) всегда ноль — то есть актор перемещения теряется по дороге.
import { describe, expect, it, vi } from 'vitest';
import { stampTaskMoveActor } from '@core/shared/taskMoveActor';

type Filter = [string, unknown];

type Recorded = {
  payload: unknown;
  filters: Filter[];
  selected?: string;
};

function fakeClient(
  error: { message: string } | null = null,
  rows: Array<{ id: string }> = [{ id: 'history-1' }],
) {
  const recorded: Recorded[] = [];
  const chain = {
    update(payload: unknown) {
      recorded.push({ payload, filters: [] });
      return chain;
    },
    select(columns: string) {
      if (recorded.length > 0) recorded[recorded.length - 1].selected = columns;
      return chain;
    },
    eq(column: string, value: unknown) {
      recorded[recorded.length - 1].filters.push([column, value]);
      return chain;
    },
    is(column: string, value: unknown) {
      recorded[recorded.length - 1].filters.push([column, value]);
      return chain;
    },
    then(
      resolve: (value: unknown) => unknown,
      reject?: (reason: unknown) => unknown,
    ) {
      return Promise.resolve({ data: rows, error }).then(resolve, reject);
    },
  };

  const client = {
    from(table: string) {
      if (table !== 'task_column_history') {
        throw new Error(`unexpected table: ${table}`);
      }
      return chain;
    },
  };

  return { client: client as never, recorded };
}

describe('stampTaskMoveActor', () => {
  it('проставляет moved_by в строку истории по ключу (task_id, task_version)', async () => {
    const { client, recorded } = fakeClient();

    const ok = await stampTaskMoveActor(client, {
      taskId: 'task-1',
      taskVersion: 7,
      actorWorkerId: 'worker-9',
      source: 'test',
    });

    expect(ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].payload).toEqual({ moved_by: 'worker-9' });
    expect(recorded[0].filters).toEqual([
      ['task_id', 'task-1'],
      ['task_version', 7],
      ['moved_by', null],
    ]);
  });

  it('без актора или без версии не ходит в БД вовсе', async () => {
    const { client, recorded } = fakeClient();

    expect(
      await stampTaskMoveActor(client, {
        taskId: 'task-1',
        taskVersion: 7,
        actorWorkerId: null,
      }),
    ).toBe(false);

    expect(
      await stampTaskMoveActor(client, {
        taskId: 'task-1',
        taskVersion: undefined,
        actorWorkerId: 'worker-9',
      }),
    ).toBe(false);

    expect(recorded).toHaveLength(0);
  });

  it('нет строки под эту версию — не молчим: предупреждение в лог, успех не возвращаем', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client } = fakeClient(null, []);

    const ok = await stampTaskMoveActor(client, {
      taskId: 'task-1',
      taskVersion: 7,
      actorWorkerId: 'worker-9',
      source: 'test',
    });

    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('ошибка БД не ломает перемещение — тихо логируем и идём дальше', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client } = fakeClient({ message: 'permission denied' });

    const ok = await stampTaskMoveActor(client, {
      taskId: 'task-1',
      taskVersion: 7,
      actorWorkerId: 'worker-9',
      source: 'test',
    });

    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
