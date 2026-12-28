// src/lib/bot/eventParser.ts — Парсинг события из текста/голоса для команды /event
// Системный промт убирает речевой мусор, извлекает структуру события.
//
// Цепочка провайдеров (обе в JSON mode):
//   1. Groq openai/gpt-oss-120b — primary
//   2. NeuralDeep qwen3.6-35b-a3b-noreason — fallback, если primary упал или вернул мусор
//
// Порядок изменён 2026-12-06: NeuralDeep разбирал фразу ~11 с — это была почти
// вся задержка создания события (календарь после кэша discovery — 0,5 с).
//
// Раньше здесь был прямой вызов Groq llama-3.3-70b-versatile. Модель удалена из
// поддержки Groq 2025-08-16 (см. шапку src/lib/ai/groq.ts), API отвечал 404,
// parseEventFromText возвращал null — и /event всегда отвечал «не удалось
// распознать событие». Тесты этого не ловили: сетевой вызов был замокан.

import { chatCompletion as chatNeuralDeep } from '../ai/neuralDeepHub';
import { chatCompletionGptOss } from '../ai/groq';
import {
  buildRosterPromptBlock,
  type EventRoster,
} from './eventParticipants';

export interface ParsedEvent {
  title: string;
  description?: string | null;
  start_at: string; // ISO 8601
  end_at: string; // ISO 8601
  reminder_minutes_before: number | null; // 5, 10, 15, 30, 60, 1440 или null (без напоминания)
  participants: Array<{ name: string; telegram_id?: number; email?: string }>;
  create_telemost: boolean;
}

/** Значения напоминания, которые система умеет планировать (минуты). */
const ALLOWED_REMINDERS = [5, 10, 15, 30, 60, 1440];
/** Напоминание по умолчанию, если пользователь его не назвал. */
const DEFAULT_REMINDER_MINUTES = 15;
/** Стандартная длительность события, если конец не распознан. */
const DEFAULT_DURATION_MS = 60 * 60 * 1000;

/**
 * Часовой пояс пользователя. Решение владельца: все пользователи в Москве,
 * поэтому смещение фиксированное — UTC+03:00. В Москве нет перехода на летнее
 * время с 2014 года, так что зона и фиксированное смещение совпадают.
 */
export const USER_TIME_ZONE = 'Europe/Moscow';
const MSK_OFFSET = '+03:00';
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Строка уже содержит смещение (`Z`, `+03:00`, `-0500`) — значит, это инстант. */
const HAS_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Время от модели → инстант.
 *
 * Модель отдаёт «наивное» время (`2026-12-05T15:00:00`): формат в промпте
 * описан как `YYYY-MM-DDTHH:mm:ss`, без смещения. `Date.parse` на такой строке
 * берёт локальную зону рантайма, а на Vercel это UTC — из-за чего «в 3 часа
 * дня» превращалось в 15:00 UTC, то есть в 18:00 по Москве: событие вставало
 * на три часа позже, и напоминание приходило в 17:45 вместо 14:45.
 *
 * Строку без смещения считаем московской. Смещение в строке не трогаем —
 * это уже готовый инстант, и сдвигать его второй раз нельзя.
 */
export function toInstantMs(raw: string): number {
  const value = raw.trim().replace(' ', 'T');
  if (HAS_OFFSET.test(value)) return Date.parse(value);
  // Дата без времени — полночь по Москве, а не по UTC.
  const withTime = value.includes('T') ? value : `${value}T00:00:00`;
  return Date.parse(`${withTime}${MSK_OFFSET}`);
}

/** Текущее время в Москве строкой ISO со смещением — для промпта. */
function moscowNowIso(now: Date = new Date()): string {
  return new Date(now.getTime() + MSK_OFFSET_MS).toISOString().replace('Z', MSK_OFFSET);
}

/**
 * Системный промт для парсинга события.
 * Убирает речевые заполнители, исправляет очевидные ослышки, извлекает
 * дату/время/участников/напоминание/телемост.
 */
function buildEventParsePrompt(userInput: string, roster: EventRoster): string {
  const moscowNow = moscowNowIso();
  const rosterBlock = buildRosterPromptBlock(roster);
  return `
<role>
Ты — ассистент onitask. Преобразуй ввод пользователя в структурированное событие календаря.
Отвечай ТОЛЬКО valid JSON без markdown, без пояснений.
Today: ${moscowNow.split('T')[0]}.
Current time: ${moscowNow}.
Часовой пояс пользователя: ${USER_TIME_ZONE} (UTC${MSK_OFFSET}). Все времена, которые называет пользователь, — московские.
</role>

${rosterBlock ? `<context>\n${rosterBlock}\n</context>\n` : ''}
<instructions>
1. title: краткое название события — суть встречи, в именительном падеже, до 80 символов. Ориентир по длине — 3–7 слов по смыслу, но НЕ обрезай и не сокращай слова ради лимита.
   - НЕ включай в title дату, время, длительность, напоминание и слова «завтра», «сегодня», «в 15:00», «на 2 часа», «напомни», «без напоминания» — для них есть отдельные поля.
   - Имена участников в title оставляй полностью, с заглавной буквы и в правильном падеже, без сокращений и искажений.
   - НЕ используй сокращения и аббревиатуры, если пользователь не произносил их сам: пиши «встреча», «созвон», «обсудить», «смета» полностью, а не «встр.», «созв.», «обс.».
   - Без кавычек и без точки в конце.
   - Примеры: «завтра в 15:00 встреча с Булатом и Леной» → «Встреча с Булатом и Леной»; «12 декабря в 3 часа дня созвон, обсудить смету» → «Созвон по смете»; «напомни за 30 минут, звонок клиенту» → «Звонок клиенту».
2. start_at: ISO 8601 дата и время начала со смещением ${MSK_OFFSET} (YYYY-MM-DDTHH:mm:ss${MSK_OFFSET}). Если указано только «завтра» без времени — Assume 09:00. Если указано время без даты — сегодня.
   - Час без уточнения времени суток — это ДЕНЬ, а не ночь: «в 2 часа» = 14:00, «в 3 часа» = 15:00, «в час» = 13:00, «в 2:30» = 14:30. Пользователю неудобно говорить «в 14 часов» или «в 2 дня», поэтому 1–7 часов без уточнения превращаются в 13:00–19:00.
   - «утра» и «ночи» — как есть (02:00, 09:00). «дня» и «вечера» — +12 к часу меньше 12. Часы 8–12 без уточнения не сдвигай.
   - Примеры: «завтра в 2 часа» → завтра 14:00; «в 3 часа» → сегодня 15:00; «в 2:30» → сегодня 14:30; «в 9 часов» → сегодня 09:00; «в 2 часа ночи» → 02:00; «в 2:30 дня» → 14:30.
3. end_at: ISO 8601 дата и время окончания со смещением ${MSK_OFFSET}. По умолчанию = start_at + 1 час, если не указано иное.
4. reminder_minutes_before: извлеки из слов «за X минут», «за X часов», «за день», «напомни», «за пол часа» / «за полчаса» (= 30), «за час» (= 60). Допустимые значения: 5, 10, 15, 30, 60, 1440. Если напоминание не названо — 15. Если пользователь ЯВНО сказал «без напоминания» / «не напоминай» — 0 (ноль, не null!).
5. participants: извлеки ВСЕХ упомянутых людей — каждого отдельным элементом массива, в порядке упоминания. Не ограничивайся одним человеком: «созвон с Булатом и Леной» — это два элемента. Если человек есть в списке УЧАСТНИКИ — верни его display_name ТОЧНО как в списке, даже если пользователь назвал его иначе («Булат» → "truebulat"). Если человека в списке нет — верни имя в нормальном написании (с заглавной буквы, полностью, без обрезаний и инициалов), восстановив его по смыслу, если распознавание слегка исказило слово. Если никто не упомянут — пустой массив [].
6. create_telemost: true если в тексте есть слова «телемост», «созвон», «видеоконференция», «звонок», «видеозвонок», «online-встреча». Иначе false.
7. description: всё, что пользователь сказал, но не ушло в title, дату, время, участников, напоминание и телемост — зачем эта встреча, повестка, место, ссылки, договорённости. 1–3 предложения, до 500 символов, полными словами и предложениями.
   - ТОЛЬКО то, что есть в словах пользователя: ничего не додумывай и не добавляй от себя. При этом очевидные ошибки распознавания речи (ослышки, слипшиеся слова, неверные окончания, опечатки) исправляй по смыслу и контексту.
   - Не сокращай слова, не используй телеграфный стиль и странные аббревиатуры (не «обс.», «встр.», «созв.»).
   - Не пересказывай title и не пиши дату, время и участников ещё раз.
   - Фразы про напоминание («напомни», «напомнить», «за пол часа», «за 30 минут», «за час», «за день», «без напоминания», «не напоминай») в description НЕ пиши НИКОГДА: для них есть поле reminder_minutes_before. Если кроме напоминания сказать нечего — description = null.
   - Если такой информации нет — null.
   - Примеры: «завтра в 15:00 встреча с Булатом и Леной обсудить смету и сроки» → «Обсудить смету и сроки»; «созвон в 3 дня, обсудить квартальный план, ссылку пришлю позже» → «Обсудить квартальный план. Ссылку пришлёт позже»; «встреча с Иваном в 10:00» → null; «встреча с Иваном завтра, напомнить за пол часа» → null (напоминание ушло в reminder_minutes_before = 30); «созвон с Леной, обсудить смету, напомнить за час» → «Обсудить смету».

<language_quality>
Пиши по-русски грамотно: правильная орфография, окончания и пунктуация.
Ввод может прийти из голосового сообщения — исправляй очевидные ошибки распознавания речи по смыслу, но не меняй суть и не добавляй факты, которых не было.
НЕ сокращай слова и не придумывай аббревиатуры (не «обс.», «встр.», «созв.», «инф.»): если пользователь сам не сказал сокращение — пиши слово полностью.
Имена людей пиши полностью, с заглавной буквы, в правильном падеже; не сокращай имена до инициалов и не искажай их.
</language_quality>

<reaction_rules>
Убирай речевые заполнители из голосового ввода: «ну», «короче», «так», «эээ», «ммм», «слушай», «значит», « короче », паузы, междометия. Не включай их в title или description.
Если пользователь говорит «созвон» или «телемост» — create_telemost = true.
Если напоминание не названо — 15 мин. Если пользователь просит не напоминать — 0.
Слова про напоминание («напомни», «напомнить за …», «без напоминания», «не напоминай») не попадают ни в title, ни в description — они уже разобраны в reminder_minutes_before.
</reaction_rules>

<output_schema>
{
  "title": string,
  "description": string | null,
  "start_at": string, // ISO 8601
  "end_at": string, // ISO 8601
  "reminder_minutes_before": number,
  "participants": Array<{ name: string, telegram_id?: number, email?: string }>,
  "create_telemost": boolean
}
</output_schema>

<user_input>
${JSON.stringify(userInput)}
</user_input>
`.trim();
}

/**
 * Клауза с просьбой о напоминании: «напомни», «напомнить за пол часа»,
 * «без напоминания», «не напоминай».
 */
const REMINDER_CLAUSE = /(?:напомни|напомнить|напоминани|не напоминай)/i;

/**
 * Клауза, состоящая ТОЛЬКО из отступа времени: «за пол часа», «за 30 минут до
 * начала». Сама по себе такая фраза — это напоминание, а не повестка.
 */
const REMINDER_OFFSET_ONLY =
  /^за\s+(?:пол\s*часа|полчаса|час|день|\d+\s*(?:минут|минуты|минуту|мин|час|часа|часов|день|дня))(?:\s+до\s+\S+)?$/i;

/**
 * Выкидывает из описания фразы про напоминание.
 *
 * Модель иногда копирует «напомнить за пол часа» в description, хотя для этого
 * есть отдельное поле reminder_minutes_before: в календаре и в карточке
 * появляется вторая, противоречивая «инструкция». Промпт это запрещает, но
 * доверять запрету нельзя — вычищаем детерминированно.
 *
 * Режем по клаузам (запятая, точка, точка с запятой), чтобы вместе с мусором
 * не выбросить повестку: «Обсудить смету, напомнить за час» → «Обсудить смету».
 * Клауза вида «обсудить за 30 минут» остаётся: в ней нет глагола напоминания,
 * это часть повестки, а не инструкция.
 */
function stripReminderFromDescription(text: string): string {
  const clauses = text
    .split(/[,;.!?]+/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);

  const isReminder = (clause: string): boolean =>
    REMINDER_CLAUSE.test(clause) || REMINDER_OFFSET_ONLY.test(clause);

  // Ничего не нашли — возвращаем текст как есть: пересборка клауз через
  // запятую иначе ломала бы пунктуацию нормального описания.
  if (!clauses.some(isReminder)) return text.trim();

  return clauses.filter((clause) => !isReminder(clause)).join(', ');
}

/**
 * Приводит сырой ответ LLM к валидному событию.
 *
 * Чистая функция — тестируется без сети. Три правила, которые нельзя
 * отдавать на волю модели:
 *   • напоминание нормализуется к одному из допустимых значений,
 *     а «без напоминания» (0 от модели) превращается в null;
 *   • конец события обязан быть позже начала — иначе триггер БД
 *     validate_calendar_times отклонит INSERT и событие не создастся;
 *   • participants всегда массив, create_telemost всегда boolean.
 */
export function normalizeParsedEvent(raw: unknown): ParsedEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  const title = typeof r.title === 'string' ? r.title.trim() : '';
  const startRaw = typeof r.start_at === 'string' ? r.start_at : '';
  const endRaw = typeof r.end_at === 'string' ? r.end_at : '';
  if (!title || !startRaw || !endRaw) return null;

  const startMs = toInstantMs(startRaw);
  if (!Number.isFinite(startMs)) return null;

  // Конец позже начала: иначе INSERT упадёт на триггере БД.
  let endMs = toInstantMs(endRaw);
  if (!Number.isFinite(endMs) || endMs <= startMs) {
    endMs = startMs + DEFAULT_DURATION_MS;
  }

  // Напоминание: 0 от модели = «без напоминания» → null (триггер БД
  // не планирует job при NULL). Остальное — к ближайшему допустимому.
  const reminderRaw = r.reminder_minutes_before;
  let reminder: number | null;
  if (reminderRaw === 0) {
    reminder = null;
  } else if (typeof reminderRaw === 'number' && Number.isFinite(reminderRaw)) {
    reminder = ALLOWED_REMINDERS.reduce((prev, curr) =>
      Math.abs(curr - reminderRaw) < Math.abs(prev - reminderRaw) ? curr : prev
    );
  } else {
    reminder = DEFAULT_REMINDER_MINUTES;
  }

  const participants = Array.isArray(r.participants)
    ? r.participants.filter(
        (p): p is { name: string; telegram_id?: number; email?: string } =>
          !!p && typeof p === 'object' && typeof (p as { name?: unknown }).name === 'string',
      )
    : [];

  // Описание: модель может вернуть пустую строку или строку из пробелов
  // вместо null — в календарь и карточку такое описание уходить не должно.
  // Плюс вычищаем фразы про напоминание: они уже разобраны в отдельное поле.
  const descriptionRaw =
    typeof r.description === 'string' ? stripReminderFromDescription(r.description) : '';

  return {
    title,
    description: descriptionRaw || null,
    start_at: new Date(startMs).toISOString(),
    end_at: new Date(endMs).toISOString(),
    reminder_minutes_before: reminder,
    participants,
    create_telemost: typeof r.create_telemost === 'boolean' ? r.create_telemost : false,
  };
}

/** Провайдеры цепочки парсинга события, в порядке попыток. */
export type EventParseProvider = 'neuraldeep' | 'groq';

interface ChainStep {
  provider: EventParseProvider;
  status: 'success' | 'error';
  error?: string;
  /** Сколько заняла попытка, мс — по логу видно, кто из провайдеров тормозит. */
  ms: number;
}

/** Порядок попыток: primary → fallback. */
const PROVIDER_CHAIN: readonly EventParseProvider[] = ['groq', 'neuraldeep'];

/**
 * Разбирает ответ модели как JSON.
 * Снимает markdown-обёртку: JSON mode её не гарантирует, а потерять событие
 * из-за ```json вокруг валидного объекта было бы обидно.
 */
function parseJsonContent(raw: string): unknown {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  return JSON.parse(cleaned);
}

/**
 * Одна попытка парсинга у конкретного провайдера.
 * Ошибка сети/провайдера и невалидный ответ модели различаются только текстом
 * ошибки — в обоих случаях пробуем следующего провайдера.
 */
async function tryProvider(
  provider: EventParseProvider,
  prompt: string,
): Promise<{ parsed: ParsedEvent | null; error?: string; ms: number }> {
  const attemptStartedAt = performance.now();
  const elapsedMs = () => Math.round(performance.now() - attemptStartedAt);

  try {
    const raw =
      provider === 'neuraldeep'
        ? await chatNeuralDeep({ prompt, temperature: 0.1, max_tokens: 400 })
        : await chatCompletionGptOss({ prompt });

    if (!raw.trim()) {
      return { parsed: null, error: 'empty response', ms: elapsedMs() };
    }

    const parsed = normalizeParsedEvent(parseJsonContent(raw));
    return parsed
      ? { parsed, ms: elapsedMs() }
      : { parsed: null, error: 'response is not a valid event', ms: elapsedMs() };
  } catch (err) {
    return {
      parsed: null,
      error: err instanceof Error ? err.message : String(err),
      ms: elapsedMs(),
    };
  }
}

/**
 * Приводит час к 24-часовому виду с учётом уточнения времени суток.
 *
 * Час 1–7 без уточнения — это день: пользователю неудобно говорить «в 14 часов»
 * или «в 2 дня», поэтому «в 2 часа» = 14:00 и «в 2:30» = 14:30. «утра» и «ночи»
 * говорят явно и не сдвигаются; «дня»/«вечера» — +12 к часу меньше 12.
 * Часы 8–12 без уточнения остаются как есть.
 */
function applyDayPart(hour: number, part: string | undefined): number {
  if ((part === 'дня' || part === 'вечера') && hour < 12) return hour + 12;
  if (part === 'ночи' && hour === 12) return 0;
  const hasDayPart =
    part === 'утра' || part === 'дня' || part === 'вечера' || part === 'ночи';
  if (!hasDayPart && hour >= 1 && hour <= 7) return hour + 12;
  return hour;
}

/** Уточнение суток сразу после времени: «в 2:30 дня», «в 2 часа ночи». */
const DAY_PART_AFTER_TIME = /^\s*(?:час(?:а|ов)?)?\s*(утра|дня|вечера|ночи)?/;

/** Месяцы для разбора «12 декабря». */
const MONTH_WORDS: Record<string, number> = {
  января: 0,
  февраля: 1,
  марта: 2,
  апреля: 3,
  мая: 4,
  июня: 5,
  июля: 6,
  августа: 7,
  сентября: 8,
  октября: 9,
  ноября: 10,
  декабря: 11,
};

/**
 * Речевые заполнители, которые не должны попадать в название.
 *
 * Границы слова через `\b` здесь не годятся: в JS `\b` опирается на латиницу и
 * цифры, и для кириллицы он не срабатывает — заполнители оставались бы в
 * названии. Поэтому границы заданы пробелами явно.
 */
const FILLER_WORDS = /(?:^|\s)(ну|короче|так|эээ|ммм|слушай|значит|типа|вот)(?=\s|$)/gi;

function pad(value: number, size: number): string {
  return String(value).padStart(size, '0');
}

/** Дата в московском календаре, сдвинутая на несколько дней. */
function shiftDays(
  base: { y: number; m: number; d: number },
  days: number
): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(base.y, base.m, base.d + days));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth(), d: dt.getUTCDate() };
}

/**
 * Детерминированный разбор события — последняя ступень цепочки.
 *
 * Срабатывает, только когда обе модели отказали: раньше в этом случае бот
 * отвечал «не удалось распознать событие», хотя дата и время часто названы
 * прямо в тексте. Модель лучше понимает речь, поэтому это не замена ей, а
 * страховка от полного отказа.
 *
 * Что понимает: «сегодня / завтра / послезавтра», «12.12», «12 декабря»,
 * «в 15:00», «в 3 часа дня», «на 2 часа», «за 30 минут», «без напоминания».
 * Участников находит только по точному вхождению `display_name` в текст —
 * «Булат» без модели в `truebulat` не превратится, и такой участник честно
 * попадёт в «участник не найден».
 *
 * Возвращает null, если в тексте нет ни даты, ни времени: гадать нельзя.
 */
export function parseEventDeterministic(
  userInput: string,
  roster: EventRoster = { people: [], contexts: [] },
  now: Date = new Date()
): ParsedEvent | null {
  const text = userInput.trim();
  if (!text) return null;

  const lower = text.toLowerCase();
  const mskNow = new Date(now.getTime() + MSK_OFFSET_MS);
  const today = {
    y: mskNow.getUTCFullYear(),
    m: mskNow.getUTCMonth(),
    d: mskNow.getUTCDate(),
  };

  let date: { y: number; m: number; d: number } | null = null;
  const numeric = lower.match(/(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/);
  const worded = numeric
    ? null
    : lower.match(
        /(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)/
      );

  if (numeric) {
    const year = numeric[3] ? Number(numeric[3]) : today.y;
    date = {
      y: year < 100 ? year + 2000 : year,
      m: Number(numeric[2]) - 1,
      d: Number(numeric[1]),
    };
  } else if (worded) {
    date = { y: today.y, m: MONTH_WORDS[worded[2]], d: Number(worded[1]) };
  } else if (/послезавтра/.test(lower)) {
    date = shiftDays(today, 2);
  } else if (/завтра/.test(lower)) {
    date = shiftDays(today, 1);
  } else if (/сегодня/.test(lower)) {
    date = today;
  }

  let hour: number | null = null;
  let minute = 0;
  const withMinutes = lower.match(/в\s*(\d{1,2})[:.](\d{2})/);
  // «час/часа/часов» между числом и уточнением суток — необязательный мусор:
  // без него «в 2 часа ночи» теряло «ночи» и час считался дневным.
  const hourOnly = withMinutes
    ? null
    : lower.match(/в\s*(\d{1,2})\s*(?:час(?:а|ов)?)?\s*(утра|дня|вечера|ночи)?/);

  if (withMinutes) {
    hour = Number(withMinutes[1]);
    minute = Number(withMinutes[2]);
    // «в 2:30» — тоже день, если сразу после времени нет «утра/ночи».
    const rest = lower.slice((withMinutes.index ?? 0) + withMinutes[0].length);
    hour = applyDayPart(hour, rest.match(DAY_PART_AFTER_TIME)?.[1]);
  } else if (hourOnly) {
    hour = applyDayPart(Number(hourOnly[1]), hourOnly[2]);
  } else if (lower.match(/в\s*час(?:\s|$|[,.])/)) {
    // «в час» без числа — тоже день: 13:00.
    hour = 13;
  }

  if (date === null && hour === null) return null;
  if (date === null) date = today;
  if (hour === null) hour = 9;

  const startMs = Date.parse(
    `${pad(date.y, 4)}-${pad(date.m + 1, 2)}-${pad(date.d, 2)}T${pad(hour, 2)}:${pad(
      minute,
      2
    )}:00${MSK_OFFSET}`
  );
  if (!Number.isFinite(startMs)) return null;

  let durationMs = DEFAULT_DURATION_MS;
  const hours = lower.match(/на\s*(\d+(?:[.,]\d+)?)\s*(час|часа|часов)/);
  const minutes = lower.match(/на\s*(\d+)\s*(минут|минуты|мин)/);
  if (hours) {
    durationMs = Math.round(Number(hours[1].replace(',', '.')) * 60 * 60 * 1000);
  } else if (minutes) {
    durationMs = Number(minutes[1]) * 60 * 1000;
  }
  if (durationMs <= 0) durationMs = DEFAULT_DURATION_MS;

  let reminder: number = DEFAULT_REMINDER_MINUTES;
  if (/без напоминания|не напоминай/.test(lower)) {
    reminder = 0;
  } else if (/за\s*день/.test(lower)) {
    reminder = 1440;
  } else if (/за\s*час/.test(lower)) {
    reminder = 60;
  } else {
    const explicitReminder = lower.match(/за\s*(\d+)\s*(минут|минуты|мин)/);
    if (explicitReminder) reminder = Number(explicitReminder[1]);
  }

  const participants = roster.people
    .filter((person) => {
      const name = person.displayName.toLowerCase().replace(/^@+/, '');
      return name.length > 0 && lower.includes(name);
    })
    .map((person) => ({ name: person.displayName }));

  const title = text.replace(FILLER_WORDS, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!title) return null;

  return normalizeParsedEvent({
    title,
    description: null,
    start_at: new Date(startMs).toISOString(),
    end_at: new Date(startMs + durationMs).toISOString(),
    reminder_minutes_before: reminder,
    participants,
    create_telemost:
      /телемост|созвон|видеозвонок|видеоконференц|звонок|online-встреч/i.test(lower),
  });
}

/**
 * Парсит текст события через LLM.
 *
 * `roster` — список людей из досок пользователя и описания этих досок. Без
 * него промпт остаётся прежним: модель вернёт имена как услышала, и они
 * честно попадут в «участник не найден».
 *
 * Возвращает ParsedEvent или null. null — это не «событие не распознано», а
 * «не справились ни модели, ни детерминированный разбор»: хендлер в этом
 * случае просит переформулировать.
 */
export async function parseEventFromText(
  userInput: string,
  roster: EventRoster = { people: [], contexts: [] },
): Promise<ParsedEvent | null> {
  const prompt = buildEventParsePrompt(userInput, roster);
  const startedAt = performance.now();
  const chain: ChainStep[] = [];

  for (const provider of PROVIDER_CHAIN) {
    const { parsed, error, ms } = await tryProvider(provider, prompt);

    if (parsed) {
      chain.push({ provider, status: 'success', ms });
      console.log(
        `[EventParser] provider_used: ${provider}, attempts_ms: ${Math.round(
          performance.now() - startedAt,
        )}, chain: ${chain.map((s) => `${s.provider}:${s.status}:${s.ms}ms`).join(',')}`,
      );
      return parsed;
    }

    chain.push({ provider, status: 'error', error, ms });
    console.error(`[EventParser] ${provider} failed after ${ms}ms:`, error);
  }

  // Последняя ступень — детерминированный разбор: дата и время в тексте часто
  // названы прямо, и отказ обеих моделей не должен означать «не удалось
  // распознать событие».
  const fallback = parseEventDeterministic(userInput, roster);
  if (fallback) {
    console.warn(
      `[EventParser] deterministic fallback used, attempts_ms: ${Math.round(
        performance.now() - startedAt,
      )}`,
    );
    return fallback;
  }

  console.error(
    `[EventParser] all providers failed, attempts_ms: ${Math.round(
      performance.now() - startedAt,
    )}, chain: ${chain.map((s) => `${s.provider}:${s.status}:${s.ms}ms`).join(',')}`,
  );
  return null;
}
