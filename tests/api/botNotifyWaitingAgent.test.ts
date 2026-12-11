// ONIT-92: карточка agent_waits_pickup — задача назначена на pull-агента,
// который её ещё не забрал. Чистый модуль card.ts, node-env.
import { describe, it, expect } from 'vitest';
import {
  buildTaskNotifyCard,
  type TaskCardData,
} from '../../supabase/functions/bot-notify/card';

const makeCard = (over: Partial<TaskCardData> = {}): TaskCardData => ({
  fullId: 'ONI-42',
  title: 'Починить ленту',
  description: null,
  column: 'in_progress',
  isInbox: false,
  isBlocked: false,
  priority: 'medium',
  dueDate: null,
  assigneeName: 'Minimax',
  assignedByName: 'Пётр',
  workspaceHandle: 'acme',
  clarityScore: null,
  ...over,
});

describe('bot-notify card: waiting_agent (ONIT-92)', () => {
  it('заголовок говорит, что задача ждёт агента', () => {
    const res = buildTaskNotifyCard(makeCard(), 'waiting_agent');
    expect(res.text).toContain('⏳ Задача <b>ONI-42</b> ждёт агента');
  });

  it('называет агента и объясняет, почему он не забрал задачу', () => {
    const res = buildTaskNotifyCard(makeCard(), 'waiting_agent', { agentName: 'Minimax' });
    expect(res.text).toContain('Агент Minimax задачу ещё не забрал');
    expect(res.text).toContain('нет активного подключения');
  });

  it('без имени агента карточка остаётся понятной', () => {
    const res = buildTaskNotifyCard(makeCard(), 'waiting_agent');
    expect(res.text).toContain('Агент задачу ещё не забрал');
  });

  it('имя агента экранируется — HTML из имени не попадает в разметку', () => {
    const res = buildTaskNotifyCard(makeCard(), 'waiting_agent', { agentName: '<b>Бот</b>' });
    expect(res.text).toContain('&lt;b&gt;Бот&lt;/b&gt;');
    expect(res.text).not.toContain('<b>Бот</b>');
  });

  it('кнопка ведёт в задачу, а не в комментарии', () => {
    const res = buildTaskNotifyCard(makeCard(), 'waiting_agent');
    expect(res.replyMarkup.inline_keyboard.flat()).toEqual([
      expect.objectContaining({ text: 'Открыть в приложении' }),
    ]);
  });
});
