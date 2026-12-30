// Тесты terminalDelivery (210): проверяем поведение реального модуля с
// подставным Supabase-клиентом, а не упоминания в исходниках (AGENTS.md §5).
//
// Ключевые гарантии:
// - version_conflict → ops_nack('other') + очистка вложений непринятого прогона;
// - stale_claim/claim_closed → nack не вызывается; очистка только если
//   terminal_outcome IS NULL (результат точно не принят);
// - если execution закрыт с terminal_outcome, файлы не трогаем;
// - guarded retry разрешён только при целом fencing и неизменном assignee.
import { describe, it, expect, vi } from 'vitest';
import {
  cleanupOrphanedRunAttachments,
  handleTerminalRejection,
  recoverVersionConflict,
} from '../../supabase/functions/agent-runtime/terminalDelivery';

interface AttachmentRow {
  id: string;
  filename: string;
  storage_path: string;
  execution_id: string;
  source: string;
}

interface FakeState {
  task?: Record<string, unknown> | null;
  execution?: Record<string, unknown> | null;
  attachments?: AttachmentRow[];
  nackResponse?: { data: unknown; error: { message: string } | null };
}

function makeFakeSupabase(initial: FakeState = {}) {
  const state = {
    task: initial.task ?? null,
    execution: initial.execution ?? null,
    attachments: initial.attachments ?? [],
    nackResponse: initial.nackResponse ?? { data: { nacked: true, requeued: true }, error: null },
  };
  const log = {
    rpc: [] as Array<{ name: string; args: Record<string, unknown> }>,
    deletedIds: [] as string[],
    removedPaths: [] as string[],
  };

  const from = (table: string) => {
    let deleting = false;
    let filters: Record<string, unknown> = {};
    let inFilter: { col: string; values: unknown[] } | null = null;

    const result = () => {
      if (table === 'task_attachments') {
        if (deleting) {
          const ids = new Set((inFilter?.values ?? []).map(String));
          const removed = state.attachments.filter((a) => ids.has(a.id));
          state.attachments = state.attachments.filter((a) => !ids.has(a.id));
          log.deletedIds.push(...removed.map((a) => a.id));
          return { data: null, error: null };
        }
        const rows = state.attachments.filter(
          (a) =>
            (filters.execution_id === undefined || a.execution_id === filters.execution_id) &&
            (filters.source === undefined || a.source === filters.source),
        );
        return {
          data: rows.map((a) => ({ id: a.id, filename: a.filename, storage_path: a.storage_path })),
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      delete: () => {
        deleting = true;
        return builder;
      },
      eq: (col: string, value: unknown) => {
        filters[col] = value;
        return builder;
      },
      in: (col: string, values: unknown[]) => {
        inFilter = { col, values };
        return builder;
      },
      maybeSingle: async () => {
        if (table === 'tasks') return { data: state.task, error: null };
        if (table === 'task_executions') return { data: state.execution, error: null };
        return { data: null, error: null };
      },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve),
    };
    return builder;
  };

  const client = {
    from,
    rpc: async (name: string, args: Record<string, unknown>) => {
      log.rpc.push({ name, args });
      if (name === 'ops_nack') return state.nackResponse;
      return { data: null, error: { message: `unexpected rpc ${name}` } };
    },
    storage: {
      from: () => ({
        remove: async (paths: string[]) => {
          log.removedPaths.push(...paths);
          return { error: null };
        },
      }),
    },
  };

  return { client: client as never, state, log };
}

const baseRejection = {
  workspaceId: 'ws-1',
  taskId: 'task-1',
  executionId: 'exec-1',
  runtimeId: 'rt-1',
  receipt: 'rcpt-1',
  expectedVersion: 2,
  actualVersion: 3,
  retried: true,
};

describe('recoverVersionConflict: guarded retry', () => {
  const opts = {
    taskId: 'task-1',
    executionId: 'exec-1',
    expectedVersion: 2,
    snapshotAssignedTo: 'agent-worker-1',
  };

  it('разрешает retry, когда fencing цел и версия изменилась', async () => {
    const { client } = makeFakeSupabase({
      task: { version: 3, column: 'in_progress', active_claim_id: 'exec-1', assigned_to: 'agent-worker-1' },
    });
    const res = await recoverVersionConflict(client, opts);
    expect(res).toMatchObject({ ok: true, version: 3, actualVersion: 3 });
  });

  it('запрещает retry, если задачу переместили (claim потерян)', async () => {
    const { client } = makeFakeSupabase({
      task: { version: 3, column: 'done', active_claim_id: 'exec-1', assigned_to: 'agent-worker-1' },
    });
    expect(await recoverVersionConflict(client, opts)).toMatchObject({ ok: false, reason: 'column_changed' });

    const lost = makeFakeSupabase({
      task: { version: 3, column: 'in_progress', active_claim_id: null, assigned_to: 'agent-worker-1' },
    });
    expect(await recoverVersionConflict(lost.client, opts)).toMatchObject({ ok: false, reason: 'claim_lost' });
  });

  it('запрещает retry, если переназначили исполнителя или версия не менялась', async () => {
    const reassigned = makeFakeSupabase({
      task: { version: 3, column: 'in_progress', active_claim_id: 'exec-1', assigned_to: 'human-1' },
    });
    expect(await recoverVersionConflict(reassigned.client, opts)).toMatchObject({ ok: false, reason: 'assignee_changed' });

    const sameVersion = makeFakeSupabase({
      task: { version: 2, column: 'in_progress', active_claim_id: 'exec-1', assigned_to: 'agent-worker-1' },
    });
    expect(await recoverVersionConflict(sameVersion.client, opts)).toMatchObject({ ok: false, reason: 'version_unchanged' });
  });
});

describe('handleTerminalRejection: отказ терминала', () => {
  const attachments: AttachmentRow[] = [
    { id: 'att-1', filename: 'result.docx', storage_path: 'ws/task/exec-1/a.docx', execution_id: 'exec-1', source: 'hosted_runtime' },
    { id: 'att-2', filename: 'result.md', storage_path: 'ws/task/exec-1/b.md', execution_id: 'exec-1', source: 'hosted_runtime' },
    { id: 'att-3', filename: 'old.docx', storage_path: 'ws/task/exec-old/c.docx', execution_id: 'exec-old', source: 'hosted_runtime' },
  ];

  it('version_conflict → ops_nack(other) и удаление только вложений этого execution', async () => {
    const { client, state, log } = makeFakeSupabase({
      attachments: [...attachments],
      execution: { status: 'open', terminal_outcome: null },
    });
    const res = await handleTerminalRejection(client, { ...baseRejection, code: 'version_conflict' });

    expect(res).toMatchObject({ nacked: true, cleaned: true, removed: 2 });
    expect(log.rpc).toHaveLength(1);
    expect(log.rpc[0].name).toBe('ops_nack');
    expect(log.rpc[0].args).toMatchObject({
      p_execution_id: 'exec-1',
      p_reason: 'other',
    });
    expect(String(log.rpc[0].args.p_detail)).toContain('expected=2 actual=3');
    expect(log.deletedIds.sort()).toEqual(['att-1', 'att-2']);
    expect(log.removedPaths.sort()).toEqual(['ws/task/exec-1/a.docx', 'ws/task/exec-1/b.md']);
    expect(state.attachments.map((a) => a.id)).toEqual(['att-3']);
  });

  it('stale_claim без nack: чистит, если terminal_outcome IS NULL', async () => {
    const { client, log } = makeFakeSupabase({
      attachments: [...attachments],
      execution: { status: 'closed', terminal_outcome: null },
    });
    const res = await handleTerminalRejection(client, { ...baseRejection, code: 'stale_claim', retried: false });

    expect(log.rpc).toHaveLength(0);
    expect(res).toMatchObject({ nacked: false, cleaned: true, removed: 2, executionTerminalOutcome: null });
  });

  it('stale_claim при открытом execution → закрывает nack-ом и чистит вложения', async () => {
    const { client, log } = makeFakeSupabase({
      attachments: [...attachments],
      execution: { status: 'open', terminal_outcome: null },
    });
    const res = await handleTerminalRejection(client, { ...baseRejection, code: 'stale_claim', retried: false });

    expect(res).toMatchObject({ nacked: true, cleaned: true, removed: 2, executionTerminalOutcome: null });
    expect(log.rpc).toHaveLength(1);
    expect(log.rpc[0].args).toMatchObject({ p_reason: 'other' });
    expect(String(log.rpc[0].args.p_detail)).toContain('terminal_rejected: stale_claim');
    expect(log.deletedIds.sort()).toEqual(['att-1', 'att-2']);
  });

  it('execution cancelled (остановлен человеком): файлы прогона сохраняются', async () => {
    const { client, state, log } = makeFakeSupabase({
      attachments: [...attachments],
      execution: { status: 'cancelled', terminal_outcome: null },
    });
    const res = await handleTerminalRejection(client, { ...baseRejection, code: 'claim_closed', retried: false });

    expect(log.rpc).toHaveLength(0);
    expect(res).toMatchObject({
      nacked: false,
      cleaned: false,
      removed: 0,
      executionStatus: 'cancelled',
      executionTerminalOutcome: null,
    });
    expect(state.attachments).toHaveLength(3);
    expect(log.deletedIds).toEqual([]);
  });

  it('claim_closed без nack: принятые терминалом файлы не трогает', async () => {
    const { client, state, log } = makeFakeSupabase({
      attachments: [...attachments],
      execution: { status: 'closed', terminal_outcome: 'review' },
    });
    const res = await handleTerminalRejection(client, { ...baseRejection, code: 'claim_closed', retried: false });

    expect(log.rpc).toHaveLength(0);
    expect(res).toMatchObject({ nacked: false, cleaned: false, removed: 0, executionTerminalOutcome: 'review' });
    expect(state.attachments).toHaveLength(3);
    expect(log.deletedIds).toEqual([]);
  });

  it('version_conflict, но execution уже закрыт с outcome → nack не принят, файлы остаются', async () => {
    const { client, state, log } = makeFakeSupabase({
      attachments: [...attachments],
      execution: { status: 'closed', terminal_outcome: 'escalate' },
      nackResponse: { data: { error: { code: 'claim_closed' } }, error: null },
    });
    const res = await handleTerminalRejection(client, { ...baseRejection, code: 'version_conflict' });

    expect(log.rpc[0].name).toBe('ops_nack');
    expect(res).toMatchObject({ nacked: false, cleaned: false, removed: 0, executionTerminalOutcome: 'escalate' });
    expect(state.attachments).toHaveLength(3);
  });
});

describe('cleanupOrphanedRunAttachments: handleDueRun', () => {
  it('удаляет вложения execution и их объекты Storage', async () => {
    const { client, state, log } = makeFakeSupabase({
      attachments: [
        { id: 'att-1', filename: 'a.docx', storage_path: 'ws/task/exec-1/a.docx', execution_id: 'exec-1', source: 'hosted_runtime' },
        { id: 'att-2', filename: 'b.docx', storage_path: 'ws/task/exec-2/b.docx', execution_id: 'exec-2', source: 'hosted_runtime' },
      ],
    });
    const res = await cleanupOrphanedRunAttachments(client, {
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
    });

    expect(res).toMatchObject({ cleaned: true, removed: 1 });
    expect(log.deletedIds).toEqual(['att-1']);
    expect(log.removedPaths).toEqual(['ws/task/exec-1/a.docx']);
    expect(state.attachments.map((a) => a.id)).toEqual(['att-2']);
  });

  it('не падает, если вложений нет', async () => {
    const { client, log } = makeFakeSupabase();
    const res = await cleanupOrphanedRunAttachments(client, {
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
    });
    expect(res).toMatchObject({ cleaned: true, removed: 0 });
    expect(log.removedPaths).toEqual([]);
  });
});
