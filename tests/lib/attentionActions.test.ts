import { describe, expect, it } from 'vitest';
import {
  cleanupStaleOverloadState,
  staleOverloadStateRefs,
  validateReassignTarget,
  type AttentionStateDeleter,
} from '@/lib/server/attentionActions';

const HUMAN = { id: 'worker-target', workspace_id: 'ws-1', type: 'human', is_active: true };

describe('validateReassignTarget', () => {
  it('принимает активного человека того же воркспейса', () => {
    expect(validateReassignTarget(HUMAN, 'worker-src', 'ws-1')).toEqual({ ok: true });
  });

  it('отклоняет отсутствующего получателя', () => {
    expect(validateReassignTarget(null, 'worker-src', 'ws-1')).toEqual({
      ok: false,
      error: 'target_not_found',
    });
  });

  it('отклоняет участника чужого воркспейса', () => {
    expect(
      validateReassignTarget({ ...HUMAN, workspace_id: 'ws-2' }, 'worker-src', 'ws-1'),
    ).toEqual({ ok: false, error: 'target_other_workspace' });
  });

  it('отклоняет неактивного участника', () => {
    expect(validateReassignTarget({ ...HUMAN, is_active: false }, 'worker-src', 'ws-1')).toEqual({
      ok: false,
      error: 'target_inactive',
    });
  });

  it('отклоняет агента', () => {
    expect(validateReassignTarget({ ...HUMAN, type: 'agent' }, 'worker-src', 'ws-1')).toEqual({
      ok: false,
      error: 'target_not_human',
    });
  });

  it('отклоняет передачу самому себе', () => {
    expect(
      validateReassignTarget({ ...HUMAN, id: 'worker-src' }, 'worker-src', 'ws-1'),
    ).toEqual({ ok: false, error: 'target_is_source' });
  });
});

const stateRow = (
  item_kind: string,
  item_ref: string,
  processed_at: string | null,
  workspace_id = 'ws-1',
) => ({ workspace_id, item_kind, item_ref, processed_at });

describe('staleOverloadStateRefs', () => {
  it('возвращает отметку участника, которого больше нет в overloaded_workers', () => {
    expect(
      staleOverloadStateRefs([stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z')], []),
    ).toEqual([{ workspace_id: 'ws-1', item_ref: 'worker-1' }]);
  });

  it('не трогает отметку участника, который перегружен прямо сейчас', () => {
    expect(
      staleOverloadStateRefs(
        [stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z')],
        [{ id: 'worker-1', workspace_id: 'ws-1' }],
      ),
    ).toEqual([]);
  });

  it('не трогает необработанные строки и строки других видов', () => {
    expect(
      staleOverloadStateRefs(
        [stateRow('overload', 'worker-1', null), stateRow('unblocked', 'task-1', '2026-12-11T00:00:00Z')],
        [],
      ),
    ).toEqual([]);
  });

  it('учитывает воркспейс: одноимённый участник другой доски не спасает отметку', () => {
    expect(
      staleOverloadStateRefs(
        [stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z', 'ws-1')],
        [{ id: 'worker-1', workspace_id: 'ws-2' }],
      ),
    ).toEqual([{ workspace_id: 'ws-1', item_ref: 'worker-1' }]);
  });

  it('не дублирует одну и ту же отметку', () => {
    expect(
      staleOverloadStateRefs(
        [
          stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z'),
          stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z'),
        ],
        [],
      ),
    ).toEqual([{ workspace_id: 'ws-1', item_ref: 'worker-1' }]);
  });
});

function makeDeleter(error: unknown = null, failOnRef?: string) {
  const calls: Array<Record<string, string>> = [];
  const client: AttentionStateDeleter = {
    from(table: string) {
      return {
        delete() {
          const current: Record<string, string> = { table };
          return {
            eq(column: string, value: string) {
              current[column] = value;
              return {
                eq(column2: string, value2: string) {
                  current[column2] = value2;
                  return {
                    eq(column3: string, value3: string) {
                      current[column3] = value3;
                      calls.push({ ...current });
                      const err = failOnRef && current.item_ref === failOnRef ? error : null;
                      return Promise.resolve({ error: err });
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };
  return { client, calls };
}

describe('cleanupStaleOverloadState', () => {
  it('удаляет только устаревшие отметки и только по виду overload', async () => {
    const { client, calls } = makeDeleter();

    const deleted = await cleanupStaleOverloadState(
      client,
      [
        stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z'),
        stateRow('overload', 'worker-2', '2026-12-11T00:00:00Z'),
        stateRow('unblocked', 'task-1', '2026-12-11T00:00:00Z'),
      ],
      [{ id: 'worker-2', workspace_id: 'ws-1' }],
    );

    expect(deleted).toBe(1);
    expect(calls).toEqual([
      { table: 'attention_item_state', workspace_id: 'ws-1', item_kind: 'overload', item_ref: 'worker-1' },
    ]);
  });

  it('не ходит в базу, когда устаревших отметок нет', async () => {
    const { client, calls } = makeDeleter();

    const deleted = await cleanupStaleOverloadState(client, [stateRow('overload', 'worker-1', null)], []);

    expect(deleted).toBe(0);
    expect(calls).toEqual([]);
  });

  it('ошибка одного удаления не прерывает цикл — остальные отметки снимаются', async () => {
    const { client, calls } = makeDeleter({ message: 'boom' }, 'worker-1');

    const deleted = await cleanupStaleOverloadState(
      client,
      [
        stateRow('overload', 'worker-1', '2026-12-11T00:00:00Z'),
        stateRow('overload', 'worker-2', '2026-12-11T00:00:00Z'),
      ],
      [],
    );

    expect(calls.map((c) => c.item_ref)).toEqual(['worker-1', 'worker-2']);
    expect(deleted).toBe(1);
  });

  it('ограничивает число удалений за один проход (≤ 20)', async () => {
    const { client, calls } = makeDeleter();
    const stateRows = Array.from({ length: 25 }, (_, i) =>
      stateRow('overload', `worker-${i}`, '2026-12-11T00:00:00Z'),
    );

    const deleted = await cleanupStaleOverloadState(client, stateRows, []);

    expect(calls.length).toBe(20);
    expect(deleted).toBe(20);
  });
});
