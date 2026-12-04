// src/lib/bot/eventParser.ts — Парсинг события из текста/голоса для команды /event
// Системный промт убирает речевой мусор, извлекает структуру события.
// Использует Groq llama-3.3-70b-versatile (Hot Path, JSON mode).

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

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
 * Системный промт для парсинга события.
 * Убирает речевые заполнители, извлекает дату/времени/участников/напоминание/телемост.
 */
function buildEventParsePrompt(userInput: string): string {
  return `
<role>
Ты — ассистент onitask. Преобразуй ввод пользователя в структурированное событие календаря.
Отвечай ТОЛЬКО valid JSON без markdown, без пояснений.
Today: ${new Date().toISOString().split('T')[0]}.
Current time: ${new Date().toISOString()}.
</role>

<instructions>
1. title: краткое название события в именительном или nominative forme (например, «Встреча с Иваном», «Звонок с клиентом»).
2. start_at: ISO 8601 дата и время начала (YYYY-MM-DDTHH:mm:ss). Если указано только «завтра» без времени — Assume 09:00. Если указано время без даты — сегодня.
3. end_at: ISO 8601 дата и время окончания. По умолчанию = start_at + 1 час, если не указано иное.
4. reminder_minutes_before: извлеки из слов «за X минут», «за X часов», «за день», «напомни». Допустимые значения: 5, 10, 15, 30, 60, 1440. Если напоминание не названо — 15. Если пользователь ЯВНО сказал «без напоминания» / «не напоминай» — 0 (ноль, не null!).
5. participants: извлеки упомянутых людей (имена, @username, email). Если не указаны — пустой массив [].
6. create_telemost: true если в тексте есть слова «телемост», «созвон», «видеоконференция», «звонок», «видеозвонок», «online-встреча». Иначе false.
7. description: краткое описание события или null.

<reaction_rules>
Убирай речевые заполнители из голосового ввода: «ну», «короче», «так», «эээ», «ммм», «слушай», «значит», « короче », паузы, междометия. Не включай их в title или description.
Если пользователь говорит «созвон» или «телемост» — create_telemost = true.
Если напоминание не названо — 15 мин. Если пользователь просит не напоминать — 0.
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

  const startMs = Date.parse(startRaw);
  if (!Number.isFinite(startMs)) return null;

  // Конец позже начала: иначе INSERT упадёт на триггере БД.
  let endMs = Date.parse(endRaw);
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

  return {
    title,
    description: typeof r.description === 'string' ? r.description : null,
    start_at: new Date(startMs).toISOString(),
    end_at: new Date(endMs).toISOString(),
    reminder_minutes_before: reminder,
    participants,
    create_telemost: typeof r.create_telemost === 'boolean' ? r.create_telemost : false,
  };
}

/**
 * Парсит текст события через LLM (Groq).
 * Возвращает ParsedEvent или null при ошибке.
 */
export async function parseEventFromText(
  userInput: string
): Promise<ParsedEvent | null> {
  if (!GROQ_API_KEY) {
    console.error('[EventParser] GROQ_API_KEY not configured');
    return null;
  }

  const prompt = buildEventParsePrompt(userInput);

  try {
    const resp = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: userInput },
        ],
        temperature: 0.1,
        response_format: { type: 'json_object' },
      }),
    });

    if (!resp.ok) {
      console.error('[EventParser] Groq API error:', resp.status);
      return null;
    }

    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content;
    if (!content) return null;

    return normalizeParsedEvent(JSON.parse(content));
  } catch (err) {
    console.error('[EventParser] Parse error:', err);
    return null;
  }
}
