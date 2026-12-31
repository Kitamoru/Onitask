import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  findPending: vi.fn(),
  updatePending: vi.fn(),
  confirmDelete: vi.fn(),
}));
vi.mock('../../src/lib/server/assistant/deletions', () => ({
  findPendingDeletionForConfirmation: mocks.findPending,
  updatePendingDeletion: mocks.updatePending,
}));
vi.mock('../../src/lib/server/assistant/actions', () => ({
  confirmAssistantDeletion: mocks.confirmDelete,
}));

import {
  extractFullIdHint,
  handleAssistantDeletionConfirmation,
  parseAssistantDeletionConfirmation,
} from '../../src/lib/server/assistant/deleteConfirmation';

const pending = {
  id: 'p-1',
  workspace_id: 'ws-1',
  chat_id: -100500,
  requester_telegram_user_id: 425693173,
  requester_worker_id: 'w-1',
  task_id: 't-1',
  task_full_id: 'ONIT-109',
  task_title: 'Задача 109',
  task_version: 3,
  status: 'pending' as const,
  error: null,
  created_at: '',
  expires_at: '2099-01-01T00:00:00.000Z',
  resolved_at: null,
};

describe('assistant deletion confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.confirmDelete.mockResolvedValue({
      ok: true,
      task_id: 't-1',
      task_full_id: 'ONIT-109',
      task_title: 'Задача 109',
    });
  });

  it('parses confirm/cancel commands strictly', () => {
    expect(parseAssistantDeletionConfirmation('подтверждаю ONIT-109')).toBe('confirm');
    expect(parseAssistantDeletionConfirmation('да, удаляй')).toBe('confirm');
    expect(parseAssistantDeletionConfirmation('удали')).toBe('confirm');
    expect(parseAssistantDeletionConfirmation('отмена')).toBe('cancel');
    expect(parseAssistantDeletionConfirmation('нет, не надо')).toBe('cancel');
    expect(parseAssistantDeletionConfirmation('дай статус ONIT-109')).toBeNull();
    expect(parseAssistantDeletionConfirmation('что с задачей?')).toBeNull();
    expect(extractFullIdHint('подтверждаю ONIT-109')).toBe('ONIT-109');
    expect(extractFullIdHint('без идентификатора')).toBeNull();
  });

  it('confirms deletion for the requester and reports result', async () => {
    mocks.findPending.mockResolvedValue(pending);
    const reply = vi.fn(async (_text: string) => {});
    const handled = await handleAssistantDeletionConfirmation({
      workspaceId: 'ws-1',
      chatId: -100500,
      telegramUserId: 425693173,
      baseQuestion: 'подтверждаю ONIT-109',
      accessMode: 'edit_delete',
      agentName: 'Onitask',
      reply,
    });
    expect(handled).toBe(true);
    expect(mocks.confirmDelete).toHaveBeenCalledWith({
      pendingId: 'p-1',
      workspaceId: 'ws-1',
      telegramUserId: 425693173,
      agentName: 'Onitask',
    });
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('ONIT-109'));
    expect(reply.mock.calls[0][0]).toContain('удалена');
  });

  it('cancels without deleting and handles access mode change', async () => {
    mocks.findPending.mockResolvedValue(pending);
    const reply = vi.fn(async () => {});
    const cancelled = await handleAssistantDeletionConfirmation({
      workspaceId: 'ws-1',
      chatId: -100500,
      telegramUserId: 425693173,
      baseQuestion: 'отмена',
      accessMode: 'edit_delete',
      agentName: 'Onitask',
      reply,
    });
    expect(cancelled).toBe(true);
    expect(mocks.updatePending).toHaveBeenCalledWith(
      'p-1',
      expect.objectContaining({ status: 'cancelled' }),
    );
    expect(mocks.confirmDelete).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith('Удаление отменено.');

    vi.clearAllMocks();
    mocks.findPending.mockResolvedValue(pending);
    const reply2 = vi.fn(async () => {});
    await handleAssistantDeletionConfirmation({
      workspaceId: 'ws-1',
      chatId: -100500,
      telegramUserId: 425693173,
      baseQuestion: 'подтверждаю',
      accessMode: 'read_only',
      agentName: 'Onitask',
      reply: reply2,
    });
    expect(mocks.confirmDelete).not.toHaveBeenCalled();
    expect(mocks.updatePending).toHaveBeenCalledWith(
      'p-1',
      expect.objectContaining({ status: 'cancelled', error: 'access_mode_changed' }),
    );
  });

  it('ignores non-confirmation text and missing pending request', async () => {
    const reply = vi.fn(async () => {});
    expect(
      await handleAssistantDeletionConfirmation({
        workspaceId: 'ws-1', chatId: -100500, telegramUserId: 1,
        baseQuestion: 'какой статус ONIT-109?', accessMode: 'edit_delete',
        agentName: 'Onitask', reply,
      }),
    ).toBe(false);
    mocks.findPending.mockResolvedValue(null);
    expect(
      await handleAssistantDeletionConfirmation({
        workspaceId: 'ws-1', chatId: -100500, telegramUserId: 1,
        baseQuestion: 'подтверждаю', accessMode: 'edit_delete',
        agentName: 'Onitask', reply,
      }),
    ).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });
});
