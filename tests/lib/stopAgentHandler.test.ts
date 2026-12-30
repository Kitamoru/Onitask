// ONIT-86/87: обработчик кнопки «Остановить» (st:stop:<task_id>) в боте.
// Дёргаем реальный handleStopAgentCallback с подставным Supabase/Telegram:
// права и idempotency проверяются через RPC ops_cancel, ответ пользователю —
// через answerCallbackQuery, сообщение обновляется без кнопки.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  answerCallbackQuery: vi.fn(async (..._args: unknown[]) => undefined),
  editMessageText: vi.fn(async (..._args: unknown[]) => undefined),
  createClient: vi.fn((..._args: unknown[]) => undefined),
  resolveProfileId: vi.fn(async (..._args: unknown[]) => 'profile-1'),
}));
vi.mock('@core/bot', () => ({
  answerCallbackQuery: (...args: unknown[]) => mocks.answerCallbackQuery(...args),
  editMessageText: (...args: unknown[]) => mocks.editMessageText(...args),
  escapeHtml: (s: string) => s,
}));
vi.mock('@/lib/bot/workspaceResolver', () => ({
  resolveProfileId: (...args: unknown[]) => mocks.resolveProfileId(...args),
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => mocks.createClient(...args),
}));

import {
  handleStopAgentCallback,
  parseStopAgentCallback,
} from '@/lib/bot/stopAgentHandler';

const { answerCallbackQuery, editMessageText, createClient } = mocks;

function makeSupabase(opts: {
  task?: Record<string, unknown> | null;
  actor?: Record<string, unknown> | null;
  latestExec?: { id: string; status: string } | null;
  rpcResult?: { data: unknown; error: null | { message: string } };
}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    from(table: string) {
      if (table === 'tasks') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: opts.task ?? null, error: null }) }),
          }),
        };
      }
      if (table === 'workers') {
        return {
          select: () => {
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.maybeSingle = async () => ({ data: opts.actor ?? null, error: null });
            return chain;
          },
        };
      }
      if (table === 'task_executions') {
        return {
          select: () => {
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.order = () => chain;
            chain.limit = () => chain;
            chain.maybeSingle = async () => ({ data: opts.latestExec ?? null, error: null });
            return chain;
          },
        };
      }
      throw new Error('unexpected table ' + table);
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return opts.rpcResult ?? { data: { success: true }, error: null };
    },
  };
  return { client, rpcCalls };
}

const baseParams = {
  callbackQueryId: 'cbq-1',
  taskId: 'task-1',
  telegramUserId: 777,
  chatId: 555,
  messageId: 42,
  messageText: '⚙️ Задача ONIT-125 взята агентом «Onitask» в работу',
};

describe('parseStopAgentCallback', () => {
  it('разбирает st:stop:<uuid> и отсеивает мусор', () => {
    expect(parseStopAgentCallback('st:stop:task-uuid-1')).toEqual({ taskId: 'task-uuid-1' });
    expect(parseStopAgentCallback('st:stop')).toBeNull();
    expect(parseStopAgentCallback('st:other:task-1')).toBeNull();
    expect(parseStopAgentCallback('ra:approve:task-1')).toBeNull();
    expect(parseStopAgentCallback('st:stop:')).toBeNull();
  });
});

describe('handleStopAgentCallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
    delete process.env.TELEGRAM_BOT_TOKEN;
  });

  it('останавливает выполнение через ops_cancel и убирает кнопку из сообщения', async () => {
    const { client, rpcCalls } = makeSupabase({
      task: { id: 'task-1', workspace_id: 'ws-1', active_claim_id: 'exec-1' },
      actor: { id: 'actor-1', display_name: 'kitamoru', role: 'owner' },
    });
    createClient.mockReturnValue(client as never);

    await handleStopAgentCallback(baseParams);

    expect(rpcCalls).toEqual([
      {
        name: 'ops_cancel',
        args: {
          p_execution_id: 'exec-1',
          p_actor_worker_id: 'actor-1',
          p_reason: null,
        },
      },
    ]);
    expect(answerCallbackQuery).toHaveBeenCalledWith('', {
      callback_query_id: 'cbq-1',
      text: 'Выполнение остановлено',
    });
    expect(editMessageText).toHaveBeenCalledTimes(1);
    const editPayload = (editMessageText.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(String(editPayload.text)).toContain('Остановлено');
    expect(String(editPayload.text)).toContain('kitamoru');
    expect(editPayload.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it('forbidden от ops_cancel → show_alert с объяснением прав, сообщение не меняется', async () => {
    const { client } = makeSupabase({
      task: { id: 'task-1', workspace_id: 'ws-1', active_claim_id: 'exec-1' },
      actor: { id: 'member-1', display_name: 'member', role: 'member' },
      rpcResult: { data: { error: { code: 'forbidden' } }, error: null },
    });
    createClient.mockReturnValue(client as never);

    await handleStopAgentCallback(baseParams);

    expect(answerCallbackQuery).toHaveBeenCalledWith('', {
      callback_query_id: 'cbq-1',
      text: 'Недостаточно прав: остановить может автор задачи, исполнитель или администратор',
      show_alert: true,
    });
    expect(editMessageText).not.toHaveBeenCalled();
  });

  it('уже отменённое исполнение: отвечает «уже остановлена» без вызова RPC', async () => {
    const { client, rpcCalls } = makeSupabase({
      task: { id: 'task-1', workspace_id: 'ws-1', active_claim_id: null },
      actor: { id: 'actor-1', display_name: 'kitamoru' },
      latestExec: { id: 'exec-old', status: 'cancelled' },
    });
    createClient.mockReturnValue(client as never);

    await handleStopAgentCallback(baseParams);

    expect(rpcCalls).toHaveLength(0);
    expect(answerCallbackQuery).toHaveBeenCalledWith('', {
      callback_query_id: 'cbq-1',
      text: 'Задача уже остановлена',
    });
    expect(editMessageText).toHaveBeenCalledTimes(1);
  });

  it('задача не выполняется → показывает alert, RPC не вызывается', async () => {
    const { client, rpcCalls } = makeSupabase({
      task: { id: 'task-1', workspace_id: 'ws-1', active_claim_id: null },
      actor: { id: 'actor-1', display_name: 'kitamoru' },
      latestExec: { id: 'exec-old', status: 'closed' },
    });
    createClient.mockReturnValue(client as never);

    await handleStopAgentCallback(baseParams);

    expect(rpcCalls).toHaveLength(0);
    expect(answerCallbackQuery).toHaveBeenCalledWith('', {
      callback_query_id: 'cbq-1',
      text: 'Задача сейчас не выполняется агентом',
      show_alert: true,
    });
  });

  it('задача не найдена → alert, RPC не вызывается', async () => {
    const { client, rpcCalls } = makeSupabase({ task: null });
    createClient.mockReturnValue(client as never);

    await handleStopAgentCallback(baseParams);

    expect(rpcCalls).toHaveLength(0);
    expect(answerCallbackQuery).toHaveBeenCalledWith('', {
      callback_query_id: 'cbq-1',
      text: 'Задача не найдена',
      show_alert: true,
    });
  });
});
