import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/lib/server/assistant/settings', () => ({
  checkAssistantRateLimit: vi.fn(),
  checkAssistantWorkerAllowed: vi.fn(),
  getAssistantConnector: vi.fn(),
  getAssistantSettings: vi.fn(),
  getLinkedAssistantChat: vi.fn(),
  hasAssistantQuestionForUpdate: vi.fn(),
  isAssistantConnectorUsable: vi.fn(),
  resolveAssistantWorker: vi.fn(),
}));
vi.mock('../../src/lib/server/assistant/store', () => ({
  insertAssistantQuestion: vi.fn(),
  insertAssistantUserMessage: vi.fn(),
  resolveAssistantThread: vi.fn(),
}));
vi.mock('../../src/lib/server/assistant/telegram', () => ({
  sendAssistantTelegramText: vi.fn(),
  sendAssistantTelegramDocument: vi.fn(),
}));
vi.mock('../../src/lib/server/assistant/worker', () => ({
  processAssistantQuestion: vi.fn(),
}));
vi.mock('../../src/lib/server/assistant/deleteConfirmation', () => ({
  handleAssistantDeletionConfirmation: vi.fn(),
}));

import { handleAssistantWebhook, type AssistantWebhookParams } from '../../src/lib/server/assistant/handler';
import * as settings from '../../src/lib/server/assistant/settings';
import * as store from '../../src/lib/server/assistant/store';
import * as telegram from '../../src/lib/server/assistant/telegram';
import * as worker from '../../src/lib/server/assistant/worker';
import * as deleteConfirmation from '../../src/lib/server/assistant/deleteConfirmation';

const CONNECTOR = {
  id: 'conn-1',
  workspace_id: 'ws-1',
  agent_name: 'Onitask',
  kind: 'openai_chat',
  base_url: 'https://agent.example',
  model: 'model-1',
  is_active: true,
  is_paused: false,
  revoked_at: null,
  limits: { reasoning_effort: 'low' },
};
const SETTINGS = {
  workspace_id: 'ws-1',
  connector_id: 'conn-1',
  policy: 'kb_and_board' as const,
  audience: 'members' as const,
  access_mode: 'read_only' as const,
  web_enabled: true,
  files_enabled: false,
  history_limit: 10,
  created_by: null,
  created_at: '',
  updated_at: '',
};
const WORKER = { worker: { id: 'w-1', role: 'member', display_name: 'Вадим' }, profileId: 'p-1' };

function params(overrides: Partial<AssistantWebhookParams> = {}): AssistantWebhookParams {
  return {
    updateId: 9001,
    chatId: -100500,
    chatType: 'supergroup',
    workspaceId: 'ws-1',
    userId: 425693173,
    isEdited: false,
    botUsername: 'onitask_bot',
    message: {
      message_id: 555,
      text: '@onitask_bot какой статус релиза?',
      from: { id: 425693173, is_bot: false },
      chat: { id: -100500, type: 'supergroup' },
    },
    ...overrides,
  };
}

describe('handleAssistantWebhook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.TELEGRAM_BOT_TOKEN;
    vi.mocked(settings.getLinkedAssistantChat).mockResolvedValue({
      chat_id: -100500,
      title: 'Команда',
      is_active: true,
      linked_at: '',
      assistant_enabled: true,
    });
    vi.mocked(settings.getAssistantSettings).mockResolvedValue(SETTINGS);
    vi.mocked(settings.getAssistantConnector).mockResolvedValue(CONNECTOR);
    vi.mocked(settings.isAssistantConnectorUsable).mockReturnValue(true);
    vi.mocked(settings.resolveAssistantWorker).mockResolvedValue(WORKER);
    vi.mocked(settings.checkAssistantWorkerAllowed).mockReturnValue(true);
    vi.mocked(settings.hasAssistantQuestionForUpdate).mockResolvedValue(false);
    vi.mocked(settings.checkAssistantRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(store.resolveAssistantThread).mockResolvedValue({ threadId: 'thread-1' });
    vi.mocked(store.insertAssistantUserMessage).mockResolvedValue({ ok: true, id: 'msg-user-1' });
    vi.mocked(store.insertAssistantQuestion).mockResolvedValue({ ok: true, id: 'q-1' });
    vi.mocked(telegram.sendAssistantTelegramText).mockResolvedValue({ messageId: 1 });
    vi.mocked(worker.processAssistantQuestion).mockResolvedValue('done');
    vi.mocked(deleteConfirmation.handleAssistantDeletionConfirmation).mockResolvedValue(false);
  });

  it('ignores non-group, edited, bot, commandless-empty and disabled-chat messages', async () => {
    expect(await handleAssistantWebhook(params({ chatType: 'private' }))).toBe(false);
    expect(await handleAssistantWebhook(params({ isEdited: true }))).toBe(false);
    expect(await handleAssistantWebhook(params({ message: { message_id: 1, text: '@onitask_bot hi', from: { id: 1, is_bot: true } } }))).toBe(false);
    expect(await handleAssistantWebhook(params({ message: { message_id: 1, text: '', from: { id: 1, is_bot: false } } }))).toBe(false);
    vi.mocked(settings.getLinkedAssistantChat).mockResolvedValue({
      chat_id: -100500,
      title: 'Команда',
      is_active: true,
      linked_at: '',
      assistant_enabled: false,
    });
    expect(await handleAssistantWebhook(params())).toBe(false);
    expect(store.insertAssistantQuestion).not.toHaveBeenCalled();
  });

  it('enqueues eligible member question with stripped mention and schedules worker', async () => {
    const scheduled: Array<() => Promise<void>> = [];
    const handled = await handleAssistantWebhook(
      params({
        schedule: (task) => scheduled.push(task),
        message: {
          message_id: 555,
          message_thread_id: 777,
          text: '@onitask_bot какой статус релиза?',
          from: { id: 425693173, is_bot: false },
          chat: { id: -100500, type: 'supergroup' },
          reply_to_message: { message_id: 444 },
        },
      }),
    );
    expect(handled).toBe(true);
    expect(store.resolveAssistantThread).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      chatId: -100500,
      questionMessageId: 555,
      replyToMessageId: 444,
      telegramThreadId: 777,
    });
    expect(store.insertAssistantUserMessage).toHaveBeenCalledWith({
      threadId: 'thread-1',
      workspaceId: 'ws-1',
      chatId: -100500,
      telegramMessageId: 555,
      telegramUserId: 425693173,
      workerId: 'w-1',
      content: 'какой статус релиза?',
    });
    expect(store.insertAssistantQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        connectorId: 'conn-1',
        chatId: -100500,
        threadId: 'thread-1',
        telegramUpdateId: 9001,
        workerId: 'w-1',
        role: 'member',
        question: 'какой статус релиза?',
        replyToMessageId: 555,
        messageThreadId: 777,
        policy: 'kb_and_board',
        audience: 'members',
        accessMode: 'read_only',
        webEnabled: true,
        filesEnabled: false,
      }),
    );
    expect(scheduled).toHaveLength(1);
    await scheduled[0]();
    expect(worker.processAssistantQuestion).toHaveBeenCalledWith('q-1');
  });

  it('snapshots edit_delete access mode and delegates deletion confirmation', async () => {
    vi.mocked(settings.getAssistantSettings).mockResolvedValue({
      ...SETTINGS,
      access_mode: 'edit_delete',
    });
    await handleAssistantWebhook(params());
    expect(store.insertAssistantQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ accessMode: 'edit_delete' }),
    );

    vi.clearAllMocks();
    vi.mocked(settings.getLinkedAssistantChat).mockResolvedValue({
      chat_id: -100500, title: 'Команда', is_active: true, linked_at: '', assistant_enabled: true,
    });
    vi.mocked(settings.getAssistantSettings).mockResolvedValue({
      ...SETTINGS,
      access_mode: 'edit_delete',
    });
    vi.mocked(settings.getAssistantConnector).mockResolvedValue(CONNECTOR);
    vi.mocked(settings.isAssistantConnectorUsable).mockReturnValue(true);
    vi.mocked(settings.resolveAssistantWorker).mockResolvedValue(WORKER);
    vi.mocked(settings.checkAssistantWorkerAllowed).mockReturnValue(true);
    vi.mocked(settings.hasAssistantQuestionForUpdate).mockResolvedValue(false);
    vi.mocked(settings.checkAssistantRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(store.resolveAssistantThread).mockResolvedValue({ threadId: 'thread-1' });
    vi.mocked(store.insertAssistantUserMessage).mockResolvedValue({ ok: true, id: 'm1' });
    vi.mocked(deleteConfirmation.handleAssistantDeletionConfirmation).mockResolvedValue(true);

    const handled = await handleAssistantWebhook(
      params({
        message: {
          message_id: 701,
          text: '@onitask_bot подтверждаю ONIT-109',
          from: { id: 425693173, is_bot: false },
          chat: { id: -100500, type: 'supergroup' },
        },
      }),
    );
    expect(handled).toBe(true);
    expect(deleteConfirmation.handleAssistantDeletionConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        chatId: -100500,
        telegramUserId: 425693173,
        baseQuestion: 'подтверждаю ONIT-109',
        accessMode: 'edit_delete',
        agentName: 'Onitask',
      }),
    );
    expect(store.insertAssistantQuestion).not.toHaveBeenCalled();
  });

  it('includes replied-to message text in the assistant question', async () => {
    const handled = await handleAssistantWebhook(
      params({
        message: {
          message_id: 600,
          text: '@onitask_bot сделай это',
          from: { id: 425693173, is_bot: false },
          chat: { id: -100500, type: 'supergroup' },
          reply_to_message: {
            message_id: 599,
            text: 'Вызови задачу 109 @onitask_bot',
            from: {
              id: 425693173,
              is_bot: false,
              username: 'kitamoru',
              first_name: 'Вадим',
            },
          },
        },
      }),
    );
    expect(handled).toBe(true);
    const questionCall = vi.mocked(store.insertAssistantQuestion).mock.calls[0][0];
    expect(questionCall.question).toContain('Ответ на сообщение от @kitamoru');
    expect(questionCall.question).toContain('Вызови задачу 109');
    expect(questionCall.question).toContain('Вопрос: сделай это');
    expect(questionCall.metadata).toEqual(expect.objectContaining({ reply_context_included: true }));
    expect(vi.mocked(store.insertAssistantUserMessage).mock.calls[0][0].content).toBe(
      questionCall.question,
    );
  });

  it('refuses viewer or audience-mismatched worker without enqueue', async () => {
    vi.mocked(settings.resolveAssistantWorker).mockResolvedValue({
      worker: { id: 'w-2', role: 'viewer', display_name: 'Наблюдатель' },
      profileId: 'p-2',
    });
    vi.mocked(settings.checkAssistantWorkerAllowed).mockReturnValue(false);
    const handled = await handleAssistantWebhook(params({ message: { message_id: 555, text: '@onitask_bot вопрос', from: { id: 5, is_bot: false } } }));
    expect(handled).toBe(true);
    expect(telegram.sendAssistantTelegramText).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: -100500, text: 'Ассистент доступен участникам доски.' }),
    );
    expect(store.insertAssistantQuestion).not.toHaveBeenCalled();
  });

  it('dedups by update id and enforces rate limit without enqueue', async () => {
    vi.mocked(settings.hasAssistantQuestionForUpdate).mockResolvedValue(true);
    expect(await handleAssistantWebhook(params())).toBe(true);
    expect(store.insertAssistantQuestion).not.toHaveBeenCalled();
    expect(telegram.sendAssistantTelegramText).not.toHaveBeenCalled();

    vi.mocked(settings.hasAssistantQuestionForUpdate).mockResolvedValue(false);
    vi.mocked(settings.checkAssistantRateLimit).mockResolvedValue({ allowed: false, reason: 'too_frequent' });
    expect(await handleAssistantWebhook(params())).toBe(true);
    expect(telegram.sendAssistantTelegramText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Слишком много вопросов') }),
    );
    expect(store.insertAssistantQuestion).not.toHaveBeenCalled();
  });

  it('responds unavailable when assistant not configured and rejects too-long questions', async () => {
    vi.mocked(settings.isAssistantConnectorUsable).mockReturnValue(true);
    vi.mocked(settings.getAssistantSettings).mockResolvedValue(null);
    expect(await handleAssistantWebhook(params())).toBe(true);
    expect(telegram.sendAssistantTelegramText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Ассистент сейчас недоступен.' }),
    );

    vi.resetAllMocks();
    vi.mocked(settings.getLinkedAssistantChat).mockResolvedValue({
      chat_id: -100500, title: 't', is_active: true, linked_at: '', assistant_enabled: true,
    });
    vi.mocked(settings.getAssistantSettings).mockResolvedValue(SETTINGS);
    vi.mocked(settings.getAssistantConnector).mockResolvedValue(CONNECTOR);
    vi.mocked(settings.isAssistantConnectorUsable).mockReturnValue(true);
    vi.mocked(telegram.sendAssistantTelegramText).mockResolvedValue({ messageId: 1 });
    const long = '@onitask_bot ' + 'а'.repeat(2100);
    expect(await handleAssistantWebhook(params({ message: { message_id: 1, text: long, from: { id: 1, is_bot: false } } }))).toBe(true);
    expect(telegram.sendAssistantTelegramText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('слишком длинный') }),
    );
    expect(store.insertAssistantQuestion).not.toHaveBeenCalled();
  });
});
