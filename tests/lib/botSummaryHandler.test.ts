// Тесты хендлера /summary — реальный вызов кода, без сети.
//
// Мок Supabase собирает цепочку вызовов и отдаёт заранее заданный результат по
// таблице, поэтому тесты проверяют и то, ЧТО ушло в базу (пересечение суток,
// фильтр по ролям), и то, что пришло пользователю.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Call = [string, ...unknown[]];

const state = vi.hoisted(() => ({
  profileId: 'profile-uuid' as string | null,
  tables: {} as Record<string, { data: unknown; error: unknown }>,
  recorded: [] as Array<{ table: string; calls: Call[] }>,
}));

const mockSendRichMessage = vi.hoisted(() => vi.fn<any[], any>());
const mockSendChatAction = vi.hoisted(() => vi.fn<any[], any>());
const mockSetMessageReaction = vi.hoisted(() => vi.fn<any[], any>());

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => {
      const entry = { table, calls: [] as Call[] };
      state.recorded.push(entry);

      const builder: Record<string, unknown> = {};
      for (const method of [
        'select',
        'eq',
        'neq',
        'is',
        'in',
        'lt',
        'gt',
        'gte',
        'order',
        'or',
        'limit',
      ]) {
        builder[method] = (...args: unknown[]) => {
          entry.calls.push([method, ...args] as Call);
          return builder;
        };
      }
      builder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(state.tables[table] ?? { data: [], error: null }).then(resolve, reject);
      return builder;
    },
  }),
}));

vi.mock('../../lib/bot', () => ({
  sendRichMessage: (token: any, options: any) =>
    mockSendRichMessage(token, options) ?? Promise.resolve(undefined),
  sendChatAction: (token: any, options: any) =>
    mockSendChatAction(token, options) ?? Promise.resolve(undefined),
  setMessageReaction: (token: any, chatId: any, messageId: any, reaction: any) =>
    mockSetMessageReaction(token, chatId, messageId, reaction) ?? Promise.resolve(undefined),
  escapeHtml: (str: string) =>
    String(str ?? '')
      .replace(/&/g, '\x26amp\x3B')
      .replace(/</g, '\x26lt\x3B')
      .replace(/>/g, '\x26gt\x3B'),
}));

vi.mock('../../src/lib/bot/workspaceResolver', () => ({
  resolveProfileId: async () => state.profileId,
}));

import { handleSummaryCommand } from '../../src/lib/bot/summaryHandler';
import type { Message } from '../../types/telegram';

const msg = {
  message_id: 1,
  date: 0,
  chat: { id: 42, type: 'private' },
  from: { id: 7, is_bot: false, first_name: 'Test' },
  text: '/summary',
} as unknown as Message;

const WORKERS = [
  { id: 'w1', workspace_id: 'ws-1', workspaces: { name: 'Администрация', task_prefix: 'ALPHA' } },
];

function callsFor(table: string): Call[] {
  return state.recorded.find((entry) => entry.table === table)?.calls ?? [];
}

function lastHtml(): string {
  const calls = mockSendRichMessage.mock.calls;
  const last = calls[calls.length - 1];
  return last?.[1]?.rich_message?.html ?? '';
}

function reactions(): unknown[] {
  return mockSetMessageReaction.mock.calls.map((call) => call[3]);
}

describe('handleSummaryCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.recorded = [];
    state.profileId = 'profile-uuid';
    state.tables = {
      workers: { data: WORKERS, error: null },
      calendar_events: { data: [], error: null },
      tasks: { data: [], error: null },
    };
    // 12:00 МСК 4 декабря — фиксируем «сейчас», чтобы границы суток были
    // известны тесту, а не зависели от момента запуска.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T09:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('сводка содержит событие и задачу, успех — реакция ✅', async () => {
    state.tables.calendar_events = {
      data: [
        {
          title: 'Встреча с Иваном',
          start_at: '2026-12-04T07:00:00.000Z',
          end_at: '2026-12-04T08:00:00.000Z',
          is_all_day: false,
        },
      ],
      error: null,
    };
    state.tables.tasks = {
      data: [
        {
          title: 'Починить биллинг',
          deadline: '2026-12-04T15:00:00.000Z',
          priority: 'high',
          workspace_id: 'ws-1',
          task_number: 12,
          assigned_to: 'w1',
          created_by: null,
          reviewer_id: null,
        },
      ],
      error: null,
    };

    await handleSummaryCommand(msg);

    const html = lastHtml();
    expect(html).toContain('Встреча с Иваном');
    expect(html).toContain('10:00–11:00');
    expect(html).toContain('ALPHA-12');
    expect(html).toContain('Починить биллинг');
    expect(html).toContain('Администрация');
    expect(reactions()).toContain('✅');
  });

  it('события выбираются пересечением с сутками, а не «началось после / кончилось до»', async () => {
    await handleSummaryCommand(msg);

    const calls = callsFor('calendar_events');
    const lt = calls.find(([method, column]) => method === 'lt' && column === 'start_at');
    const gt = calls.find(([method, column]) => method === 'gt' && column === 'end_at');

    expect(lt).toBeDefined();
    expect(gt).toBeDefined();
    // Границы — московские сутки: 21:00 UTC предыдущего дня … 21:00 UTC текущего.
    expect(lt?.[2]).toBe('2026-12-04T21:00:00.000Z');
    expect(gt?.[2]).toBe('2026-12-03T21:00:00.000Z');
    // Фильтр из /api/calendar/data (.or(start_at.gte…, end_at.lte…)) тащил бы
    // в сводку и будущие, и давно закончившиеся события.
    expect(calls.some(([method]) => method === 'or')).toBe(false);
  });

  it('задачи: дедлайн внутри суток, без done и без подзадач, только мои роли', async () => {
    await handleSummaryCommand(msg);

    const calls = callsFor('tasks');
    expect(calls).toContainEqual(['neq', 'column', 'done']);
    expect(calls).toContainEqual(['is', 'parent_task_id', null]);

    const gte = calls.find(([method, column]) => method === 'gte' && column === 'deadline');
    const lt = calls.find(([method, column]) => method === 'lt' && column === 'deadline');
    expect(gte?.[2]).toBe('2026-12-03T21:00:00.000Z');
    expect(lt?.[2]).toBe('2026-12-04T21:00:00.000Z');

    const or = calls.find(([method]) => method === 'or');
    expect(or?.[1]).toContain('assigned_to.in.(w1)');
    expect(or?.[1]).toContain('created_by.in.(w1)');
    expect(or?.[1]).toContain('reviewer_id.in.(w1)');
  });

  it('задача, где я только ревьюер, уходит во вторую секцию', async () => {
    state.tables.tasks = {
      data: [
        {
          title: 'Согласовать макет',
          deadline: '2026-12-04T12:00:00.000Z',
          priority: 'medium',
          workspace_id: 'ws-1',
          task_number: 3,
          assigned_to: 'someone-else',
          created_by: null,
          reviewer_id: 'w1',
        },
      ],
      error: null,
    };

    await handleSummaryCommand(msg);

    const html = lastHtml();
    expect(html).toContain('Постановщик / ревьюер');
    expect(html).toContain('(ревьюер)');
  });

  it('задача, где я и исполнитель и постановщик, не дублируется', async () => {
    state.tables.tasks = {
      data: [
        {
          title: 'Единственная',
          deadline: '2026-12-04T12:00:00.000Z',
          priority: 'medium',
          workspace_id: 'ws-1',
          task_number: 7,
          assigned_to: 'w1',
          created_by: 'w1',
          reviewer_id: null,
        },
      ],
      error: null,
    };

    await handleSummaryCommand(msg);

    const html = lastHtml();
    expect(html.split('Единственная').length - 1).toBe(1);
    expect(html).toContain('Мои задачи');
  });

  it('вчерашнее событие «на весь день» в сводку не попадает', async () => {
    state.tables.calendar_events = {
      data: [
        {
          title: 'Вчерашний отпуск',
          start_at: '2026-12-03T00:00:00.000Z',
          end_at: '2026-12-04T00:00:00.000Z',
          is_all_day: true,
        },
      ],
      error: null,
    };

    await handleSummaryCommand(msg);

    expect(lastHtml()).not.toContain('Вчерашний отпуск');
  });

  it('ошибка запроса событий — отказ, а не сводка без событий', async () => {
    state.tables.calendar_events = { data: null, error: { message: 'boom' } };

    await handleSummaryCommand(msg);

    expect(lastHtml()).toContain('Не удалось загрузить события');
    expect(reactions()).toContain('❌');
  });

  it('без профиля — подсказка про /start', async () => {
    state.profileId = null;

    await handleSummaryCommand(msg);

    expect(lastHtml()).toContain('Профиль не найден');
    expect(callsFor('workers')).toHaveLength(0);
    expect(reactions()).toContain('❌');
  });

  it('без досок — подсказка про /start', async () => {
    state.tables.workers = { data: [], error: null };

    await handleSummaryCommand(msg);

    expect(lastHtml()).toContain('ни на одной доске');
    expect(callsFor('tasks')).toHaveLength(0);
  });
});
