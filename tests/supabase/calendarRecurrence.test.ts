// 191: контракт миграции/UI регулярных событий (детекторы; поведение покрыто
// tests/lib/calendarRecurrence.test.ts и tests/api/calendarRecurrence.test.ts).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

describe('191_calendar_recurrence.sql', () => {
  const sql = read('supabase/migrations/191_calendar_recurrence.sql');

  it('добавляет колонки, self-FK и уникальность вхождения', () => {
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS recurrence_rule text');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS recurrence_until timestamptz');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS recurrence_master_id uuid');
    expect(sql).toContain('REFERENCES public.calendar_events(id)');
    expect(sql).toContain('ON DELETE CASCADE');
    expect(sql).toContain('uq_calendar_events_recurrence_occurrence');
    expect(sql).toContain('ON public.calendar_events (recurrence_master_id, start_at)');
  });
});

describe('UI и API календаря: список вариантов повторения', () => {
  it('чистая логика содержит все четыре варианта и их подписи', () => {
    const lib = read('lib/calendarRecurrence.ts');
    for (const needle of [
      "daily: 'FREQ=DAILY'",
      "weekly: 'FREQ=WEEKLY'",
      "biweekly: 'FREQ=WEEKLY;INTERVAL=2'",
      "return 'Каждый день'",
      "return 'Раз в неделю'",
      "return 'Раз в две недели'",
      "return 'Не повторяется'",
      "['none', 'daily', 'weekly', 'biweekly']",
    ]) {
      expect(lib).toContain(needle);
    }
  });

  it('EventDetailSheet: раскрывающийся список вместо тоггла', () => {
    const sheet = read('src/components/calendar/EventDetailSheet.tsx');
    expect(sheet).toContain('Регулярные события');
    expect(sheet).toContain('aria-expanded={recurrenceOpen}');
    expect(sheet).toContain('role="listbox"');
    expect(sheet).toContain('RECURRENCE_OPTIONS.map((option)');
    expect(sheet).toContain('recurrenceOptionLabel(currentOption)');
    expect(sheet).toContain('onEditRecurrence');
    expect(sheet).not.toContain('role="switch"');
  });

  it('calendar/data: get_events догенерирует горизонт и отдаёт правило мастера вхождениям', () => {
    const route = read('src/app/api/calendar/data/route.ts');
    expect(route).toContain('topUpProfileRecurrences(supabase as any, targetProfile)');
    expect(route).toContain("case 'set_recurrence':");
    expect(route).toContain('isRecurrenceOption(option)');
    expect(route).toContain('setEventRecurrenceOption(supabase as any, event as any, option)');
    expect(route).toContain('ruleByMaster');
    expect(route).toContain("select('id, recurrence_rule')");
  });

  it('calendar page прокидывает обработчик выбора варианта в карточку', () => {
    const page = read('src/app/calendar/page.tsx');
    expect(page).toContain('setEventRecurrence');
    expect(page).toContain('handleRecurrenceUpdate');
    expect(page).toContain('recurrenceRuleForOption(option)');
    expect(page).toContain('onEditRecurrence={handleRecurrenceUpdate}');
  });
});
