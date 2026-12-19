/**
 * getTaskColumnHistory (lib/shared/mcpAuth.ts) — история перемещений задачи
 * в агентском контексте.
 *
 * Дефект, который закрывает тест: читатель фильтровал по
 * task_column_history.workspace_id — такого столбца в таблице нет. PostgREST
 * отвечал 42703, ошибка глоталась в catch, и агент ВСЕГДА получал пустую
 * историю (при том что в таблице 365 реальных записей).
 *
 * Изоляция по доске теперь идёт через tasks: задача должна принадлежать
 * workspace, иначе — пусто. Тест проверяет именно вызовы (аргументы запроса),
 * а не текст исходника.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown>;
type EqCall = { table: string; column: string; value: unknown };

const { state, fakeClient } = vi.hoisted(() => {
  const state = {
    taskRow: null as Row | null,
    taskError: null as { message: string } | null,
    historyRows: [] as Row[],
    historyError: null as { message: string } | null,
    eqCalls: [] as Array<{ table: string; column: string; value: unknown }>,
    selectCalls: [] as Array<{ table: string; columns: string }>,
  };

  const fakeClient = {
    from: (table: string) => {
      const self: Record<string, unknown> = {};
      self.select = (columns: string) => {
        state.selectCalls.push({ table, columns });
        return self;
      };
      self.eq = (column: string, value: unknown) => {
        state.eqCalls.push({ table, column, value });
        return self;
      };
      self.order = () => self;
      self.maybeSingle = async () => ({
        data: table === 'tasks' ? state.taskRow : null,
        error: table === 'tasks' ? state.taskError : null,
      });
      self.then = (
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => {
        // Если читатель выбрал удалённый столбец metadata, PostgREST в проде
        // ответил бы 42703 — моделируем ровно это, чтобы тест ловил регресс
        // поведением, а не текстом исходника.
        const historySelect = state.selectCalls
          .filter((c) => c.table === 'task_column_history')
          .pop();
        const selectsRemovedColumn = historySelect?.columns.includes('metadata') ?? false;
        return Promise.resolve({
          data:
            table === 'task_column_history'
              ? selectsRemovedColumn
                ? []
                : state.historyRows
              : [],
          error:
            table === 'task_column_history'
              ? selectsRemovedColumn
                ? { message: '42703 column task_column_history.metadata does not exist' }
                : state.historyError
              : null,
        }).then(onFulfilled, onRejected);
      };
      return self;
    },
  };

  return { state, fakeClient };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => fakeClient,
}));

import { getTaskColumnHistory } from '@core/shared/mcpAuth';

const WS = 'ws-1';
const TASK = 'task-1';

beforeEach(() => {
  state.taskRow = { id: TASK };
  state.taskError = null;
  state.historyRows = [
    { from_column: 'backlog', to_column: 'done', moved_by: null, moved_at: '2026-12-19T08:41:59Z', metadata: null },
  ];
  state.historyError = null;
  state.eqCalls = [];
  state.selectCalls = [];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
});

describe('getTaskColumnHistory — чтение истории перемещений', () => {
  it('читает историю задачи этой доски', async () => {
    const rows = await getTaskColumnHistory(WS, TASK);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ from_column: 'backlog', to_column: 'done' });
  });

  it('не выбирает удалённый столбец metadata (иначе 42703 и пустая история)', async () => {
    const rows = await getTaskColumnHistory(WS, TASK);

    // Фейк отдаёт 42703, если в выборке есть metadata, — тогда история была бы
    // пустой. Непустой результат ⇒ удалённый столбец не выбирается.
    expect(rows).toHaveLength(1);
    const historySelect = state.selectCalls.find(
      (c) => c.table === 'task_column_history',
    );
    expect(historySelect?.columns ?? '').not.toContain('metadata');
  });

  it('не фильтрует по несуществующему workspace_id в task_column_history', async () => {
    await getTaskColumnHistory(WS, TASK);
    const historyFilters = state.eqCalls.filter((c) => c.table === 'task_column_history');
    expect(
      historyFilters.some((c) => c.column === 'workspace_id'),
      'столбца workspace_id в task_column_history нет — такой фильтр даёт 42703',
    ).toBe(false);
    expect(historyFilters).toContainEqual({
      table: 'task_column_history',
      column: 'task_id',
      value: TASK,
    });
  });

  it('изоляция: чужая задача — пусто, и её история не читается', async () => {
    state.taskRow = null;
    const rows = await getTaskColumnHistory(WS, TASK);
    expect(rows).toEqual([]);
    expect(
      state.eqCalls.some((c) => c.table === 'task_column_history'),
      'историю чужой задачи читать нельзя',
    ).toBe(false);
  });

  it('ошибка БД на проверке задачи — пусто (fail-closed)', async () => {
    state.taskError = { message: 'db down' };
    state.taskRow = null;
    expect(await getTaskColumnHistory(WS, TASK)).toEqual([]);
  });

  it('ошибка чтения истории — пусто, без исключения', async () => {
    state.historyError = { message: 'read failed' };
    expect(await getTaskColumnHistory(WS, TASK)).toEqual([]);
  });
});
