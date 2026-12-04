// Тесты текста напоминания о событии — supabase/functions/calendar-reminder/message.ts.
//
// Что здесь ловится:
//   1. Описание события выводится под названием (его не было вовсе);
//   2. Экранирование реально работает. Раньше escapeHtml заменял `&` на `&`,
//      `<` на `<` и `>` на `>` — то есть не делал ничего, и `<` в тексте ломал
//      parse_mode: 'HTML': Telegram отклонял сообщение, напоминание не уходило;
//   3. Пустое описание не добавляет пустую строку;
//   4. Длинное описание обрезается: sendTelegramMessage не режет текст, а
//      Telegram отклоняет сообщения длиннее 4096 символов.

import { describe, it, expect } from 'vitest';
import {
  buildReminderMessage,
  escapeHtml,
  MAX_REMINDER_DESCRIPTION,
  type ReminderEventInput,
} from '../../supabase/functions/calendar-reminder/message';

const event: ReminderEventInput = {
  title: 'Встреча с Иваном',
  description: null,
  start_at: '2026-12-01T15:00:00.000Z',
  end_at: '2026-12-01T16:00:00.000Z',
};

describe('escapeHtml', () => {
  it('экранирует &, < и >', () => {
    expect(escapeHtml('a & <b>')).toBe('a &amp; &lt;b&gt;');
  });

  it('& заменяется первым: &lt; не превращается в &amp;lt;', () => {
    expect(escapeHtml('<')).toBe('&lt;');
    expect(escapeHtml('&lt;')).toBe('&amp;lt;');
  });
});

describe('buildReminderMessage', () => {
  it('описание выводится сразу под названием', () => {
    const lines = buildReminderMessage({
      ...event,
      description: 'Обсудить смету и сроки',
    }).split('\n');

    expect(lines[0]).toContain('Встреча с Иваном');
    expect(lines[1]).toBe('Обсудить смету и сроки');
    expect(lines[2]).toContain('Начало');
    expect(lines[3]).toContain('Длительность');
  });

  it('без описания сообщение остаётся прежним — три строки', () => {
    const lines = buildReminderMessage(event).split('\n');

    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('Начало');
  });

  it('описание из пробелов строки не добавляет', () => {
    const lines = buildReminderMessage({ ...event, description: '   ' }).split('\n');

    expect(lines).toHaveLength(3);
  });

  it('HTML в названии и описании экранируется', () => {
    const text = buildReminderMessage({
      ...event,
      title: 'Созвон <b>важен</b>',
      description: 'Смета <b>важна</b> & сроки',
    });

    expect(text).toContain('Созвон &lt;b&gt;важен&lt;/b&gt;');
    expect(text).toContain('Смета &lt;b&gt;важна&lt;/b&gt; &amp; сроки');
  });

  it('длинное описание обрезается с многоточием', () => {
    const text = buildReminderMessage({
      ...event,
      description: 'я'.repeat(2000),
    });

    const descriptionLine = text.split('\n')[1];
    expect(descriptionLine.length).toBeLessThanOrEqual(MAX_REMINDER_DESCRIPTION);
    expect(descriptionLine.endsWith('…')).toBe(true);
  });
});
