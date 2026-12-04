// Тесты нормализации события (/event) — чистая функция без сети.
//
// Регрессии, которые эти тесты ловят:
//   1. «без напоминания» превращалось в 15 минут (null от модели нельзя
//      отличить от «не назвал» — поэтому модель отдаёт 0, а он превращается
//      в null, и триггер БД не планирует job);
//   2. end_at <= start_at — INSERT падал бы на триггере validate_calendar_times,
//      и событие не создавалось бы вообще;
//   3. participants приходили массивом мусора и ломали .map() в хендлере.
import { describe, it, expect } from 'vitest';
import { normalizeParsedEvent } from '../../src/lib/bot/eventParser';

const base = {
  title: 'Встреча с Иваном',
  start_at: '2026-12-01T15:00:00.000Z',
  end_at: '2026-12-01T16:00:00.000Z',
  reminder_minutes_before: 30,
  participants: [],
  create_telemost: false,
};

describe('normalizeParsedEvent', () => {
  it('валидное событие проходит без изменений', () => {
    const parsed = normalizeParsedEvent(base);
    expect(parsed).not.toBeNull();
    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(parsed?.reminder_minutes_before).toBe(30);
  });

  it('0 от модели = «без напоминания» → null, а не 15', () => {
    const parsed = normalizeParsedEvent({ ...base, reminder_minutes_before: 0 });
    expect(parsed?.reminder_minutes_before).toBeNull();
  });

  it('напоминание не названо → дефолт 15', () => {
    const parsed = normalizeParsedEvent({
      ...base,
      reminder_minutes_before: undefined,
    });
    expect(parsed?.reminder_minutes_before).toBe(15);
  });

  it('напоминание вне списка → ближайшее допустимое', () => {
    expect(
      normalizeParsedEvent({ ...base, reminder_minutes_before: 33 })
        ?.reminder_minutes_before,
    ).toBe(30);
    expect(
      normalizeParsedEvent({ ...base, reminder_minutes_before: 120 })
        ?.reminder_minutes_before,
    ).toBe(60);
  });

  it('end_at <= start_at → конец сдвигается на час позже начала', () => {
    // Триггер БД validate_calendar_times отклоняет end_at <= start_at:
    // без этого событие вообще не создалось бы.
    const parsed = normalizeParsedEvent({
      ...base,
      end_at: '2026-12-01T15:00:00.000Z',
    });
    expect(parsed).not.toBeNull();
    expect(Date.parse(parsed!.end_at)).toBeGreaterThan(
      Date.parse(parsed!.start_at),
    );
  });

  it('битый end_at → тоже час после начала', () => {
    const parsed = normalizeParsedEvent({ ...base, end_at: 'не дата' });
    expect(Date.parse(parsed!.end_at)).toBeGreaterThan(
      Date.parse(parsed!.start_at),
    );
  });

  it('participants всегда массив объектов с name', () => {
    const parsed = normalizeParsedEvent({
      ...base,
      participants: [{ name: 'Иван' }, null, { noName: 1 }, 'строка'],
    });
    expect(Array.isArray(parsed?.participants)).toBe(true);
    expect(parsed?.participants).toHaveLength(1);
    expect(parsed?.participants[0].name).toBe('Иван');
  });

  it('create_telemost приходит булевым', () => {
    expect(
      normalizeParsedEvent({ ...base, create_telemost: 'да' })
        ?.create_telemost,
    ).toBe(false);
    expect(
      normalizeParsedEvent({ ...base, create_telemost: true })?.create_telemost,
    ).toBe(true);
  });

  it('без title / start_at / end_at → null', () => {
    expect(normalizeParsedEvent({ ...base, title: '' })).toBeNull();
    expect(normalizeParsedEvent({ ...base, start_at: '' })).toBeNull();
    expect(normalizeParsedEvent({ ...base, end_at: '' })).toBeNull();
    expect(normalizeParsedEvent(null)).toBeNull();
  });
});
