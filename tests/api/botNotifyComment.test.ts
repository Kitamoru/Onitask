// 188: карточка уведомления о комментарии / @упоминании (bot-notify).
import { describe, it, expect } from 'vitest';
import {
  buildCommentNotifyCard,
  commentNotifyDeepLink,
} from '../../supabase/functions/bot-notify/card';

const base = {
  fullId: 'ONI-42',
  title: 'Починить ленту',
  authorName: 'Иван',
  excerpt: 'Как продвигается задача?',
  isMention: false,
  commentCount: 1,
};

describe('buildCommentNotifyCard', () => {
  it('обычный комментарий: заголовок, автор, текст, кнопка в комментарии', () => {
    const res = buildCommentNotifyCard(base);
    expect(res.text).toContain('💬 Новый комментарий в задаче <b>ONI-42</b>');
    expect(res.text).toContain('<b>Иван</b>:');
    expect(res.text).toContain('<blockquote>Как продвигается задача?</blockquote>');
    expect(res.text).not.toContain('Упоминание');
    const buttons = res.replyMarkup.inline_keyboard.flat();
    expect(buttons).toEqual([
      expect.objectContaining({ text: 'Открыть комментарии' }),
    ]);
    expect(buttons[0].url).toContain('startapp=task_ONI-42_comments');
  });

  it('упоминание: отдельный заголовок и deep-link в комментарии подзадачи', () => {
    const res = buildCommentNotifyCard({
      ...base,
      fullId: 'ONI-42-SUB-1',
      isMention: true,
    });
    expect(res.text).toContain('💬 Упоминание в задаче <b>ONI-42-SUB-1</b>');
    expect(res.replyMarkup.inline_keyboard.flat()[0].url).toContain(
      'startapp=subtask_ONI-42-SUB-1_comments',
    );
  });

  it('экранирует HTML в имени, заголовке и тексте комментария', () => {
    const res = buildCommentNotifyCard({
      ...base,
      title: '<b>Заголовок</b>',
      authorName: '<script>alert(1)</script>',
      excerpt: '<i>текст</i> & ещё',
    });
    expect(res.text).toContain('&lt;b&gt;Заголовок&lt;/b&gt;');
    expect(res.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(res.text).toContain('&lt;i&gt;текст&lt;/i&gt; &amp; ещё');
    expect(res.text).not.toContain('<script>');
  });

  it('показывает число агрегированных комментариев только когда их больше одного', () => {
    expect(buildCommentNotifyCard({ ...base, commentCount: 1 }).text).not.toContain(
      'Всего новых комментариев',
    );
    expect(buildCommentNotifyCard({ ...base, commentCount: 3 }).text).toContain(
      'Всего новых комментариев по задаче: 3.',
    );
  });

  it('commentNotifyDeepLink различает задачу и подзадачу', () => {
    expect(commentNotifyDeepLink('ONI-42')).toContain('task_ONI-42_comments');
    expect(commentNotifyDeepLink('ONI-42-SUB-2')).toContain('subtask_ONI-42-SUB-2_comments');
  });
});
