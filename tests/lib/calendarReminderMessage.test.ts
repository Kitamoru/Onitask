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

// Зону рантайма закрепить нельзя: присваивание `process.env.TZ` внутри воркера
// vitest не меняет зону V8 (проверено пробой). Поэтому проверка времени ниже
// смотрит на аргумент форматирования, а не только на готовую строку.

import { describe, it, expect, vi } from 'vitest';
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

describe('время напоминания — московское', () => {
  it('форматируется с явной зоной Europe/Moscow', () => {
    // На московской машине сломанный код тоже отдал бы 18:00, поэтому ловим
    // по аргументу вызова: зона обязана быть передана явно.
    const spy = vi.spyOn(Date.prototype, 'toLocaleTimeString');

    buildReminderMessage(event);

    const options = spy.mock.calls[0][1] as Intl.DateTimeFormatOptions;
    expect(options.timeZone).toBe('Europe/Moscow');
    spy.mockRestore();
  });

  it('показывает московское время: 15:00 UTC = 18:00 МСК', () => {
    const text = buildReminderMessage(event);

    expect(text).toContain('18:00');
    expect(text).not.toContain('15:00');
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

describe('участники в напоминании', () => {
  it('строка участников идёт последней', () => {
    const lines = buildReminderMessage({
      ...event,
      participants: [{ name: 'truebulat' }, { name: 'elena_gordok' }],
    }).split('\n');

    expect(lines[lines.length - 1]).toBe(
      '👥 Участники: truebulat, elena_gordok',
    );
  });

  it('без участников сообщение остаётся прежним — три строки', () => {
    // События, созданные до появления участников, не должны получать пустую
    // строку «Участники: ».
    expect(buildReminderMessage(event).split('\n')).toHaveLength(3);
    expect(
      buildReminderMessage({ ...event, participants: null }).split('\n'),
    ).toHaveLength(3);
    expect(
      buildReminderMessage({ ...event, participants: [] }).split('\n'),
    ).toHaveLength(3);
  });

  it('пустые имена не попадают в строку', () => {
    const text = buildReminderMessage({
      ...event,
      participants: [{ name: 'truebulat' }, { name: '  ' }, { name: null }],
    });

    expect(text).toContain('👥 Участники: truebulat');
  });

  it('HTML в именах участников экранируется', () => {
    const text = buildReminderMessage({
      ...event,
      participants: [{ name: '<b>Булат</b> & Ко' }],
    });

    expect(text).toContain('&lt;b&gt;Булат&lt;/b&gt; &amp; Ко');
  });
});
