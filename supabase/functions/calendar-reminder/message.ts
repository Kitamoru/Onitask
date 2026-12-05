// supabase/functions/calendar-reminder/message.ts — текст напоминания о событии.
//
// Чистый модуль: ни Deno, ни Supabase, ни сети — поэтому проверяется vitest'ом,
// как bot-notify/card.ts и calendar-sync/ical.ts. Раньше всё это лежало в
// index.ts под @ts-nocheck, и экранирование молча не работало: тело escapeHtml
// заменяло `&` на `&`, `<` на `<` и `>` на `>`, то есть не делало ничего.
// С описанием в сообщении это перестало быть безобидным: `<` в тексте ломает
// parse_mode: 'HTML', Telegram отклоняет сообщение, и напоминание не уходит.

/** Событие в том виде, в каком его отдаёт calendar_events. */
export interface ReminderEventInput {
  title: string;
  description: string | null;
  start_at: string;
  end_at: string;
  /**
   * Участники из calendar_events.participants (jsonb).
   *
   * Поле опциональное: у событий, созданных до появления участников, колонки
   * может не быть вовсе, и напоминание должно работать как раньше.
   */
  participants?: Array<{ name?: string | null }> | null;
}

/**
 * Сколько символов описания показываем в напоминании.
 *
 * sendTelegramMessage в index.ts не режет текст, а Telegram отклоняет
 * сообщения длиннее 4096 символов — вместе с ними сгорает и само напоминание
 * (job уходит в failed). В календаре остаётся полный текст (до 5000).
 */
export const MAX_REMINDER_DESCRIPTION = 1000;

/**
 * Экранирует текст для Telegram HTML.
 *
 * `&` заменяется первым: иначе `&lt;` из `<` превратился бы в `&amp;lt;`.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Часовой пояс пользователя. Решение владельца: все пользователи в Москве,
 * смещение фиксированное — UTC+03:00 (перехода на летнее время нет с 2014
 * года, поэтому зона и смещение совпадают для любых дат).
 *
 * Без явной зоны `toLocaleTimeString` брал зону рантайма (UTC на Edge
 * Functions), и напоминание о событии на 18:00 МСК писало «Начало: 15:00» —
 * цифру, которая выглядит правдоподобно, но на три часа раньше реального
 * начала. Само напоминание при этом приходило вовремя: в тексте врало только
 * время.
 */
export const REMINDER_TIME_ZONE = 'Europe/Moscow';

function formatTime(isoString: string): string {
  return new Date(isoString).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: REMINDER_TIME_ZONE,
  });
}

function formatDuration(startAt: string, endAt: string): string {
  const diffMinutes = Math.round(
    (new Date(endAt).getTime() - new Date(startAt).getTime()) / 60000
  );

  if (diffMinutes < 60) return `${diffMinutes} мин`;

  if (diffMinutes < 1440) {
    const hours = Math.floor(diffMinutes / 60);
    const mins = diffMinutes % 60;
    return mins > 0 ? `${hours}ч ${mins}мин` : `${hours}ч`;
  }

  const days = Math.floor(diffMinutes / 1440);
  const hours = Math.floor((diffMinutes % 1440) / 60);
  return hours > 0 ? `${days}д ${hours}ч` : `${days}д`;
}

/** Обрезает описание: режется сырой текст, экранирование — после. */
function clipDescription(text: string): string {
  return text.length > MAX_REMINDER_DESCRIPTION
    ? `${text.slice(0, MAX_REMINDER_DESCRIPTION - 1)}…`
    : text;
}

/**
 * Собирает текст напоминания.
 *
 * Описание идёт сразу под названием: напоминание — это ровно тот момент, когда
 * человек читает «зачем это событие». Пустое описание строки не добавляет.
 *
 * Участники идут последней строкой: человеку важно знать, с кем встреча, и
 * для копии в календаре участника это вообще единственный способ узнать, что
 * он не один.
 */
export function buildReminderMessage(event: ReminderEventInput): string {
  const lines = [`<b>📅 Напоминание: «${escapeHtml(event.title)}»</b>`];

  const description = (event.description ?? '').trim();
  if (description) {
    lines.push(escapeHtml(clipDescription(description)));
  }

  lines.push(`⏰ Начало: ${formatTime(event.start_at)}`);
  lines.push(`📍 Длительность: ${formatDuration(event.start_at, event.end_at)}`);

  const participants = (event.participants ?? [])
    .map((p) => (p?.name ?? '').trim())
    .filter((name) => name.length > 0);

  if (participants.length > 0) {
    lines.push(`👥 Участники: ${escapeHtml(participants.join(', '))}`);
  }

  return lines.join('\n');
}
