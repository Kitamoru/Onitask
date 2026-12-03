// src/lib/bot/eventParser.ts — Парсинг события из текста/голоса для команды /event
// Системный промт убирает речевой мусор, извлекает структуру события.
// Использует Groq llama-3.3-70b-versatile (Hot Path, JSON mode).

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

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
4. reminder_minutes_before: извлеки из слов «за X минут», «за X часов», «за день», «напомни». Доступные значения: 5, 10, 15, 30, 60, 1440. Если напоминание не указано — 15 (по умолчанию). Если указано «без напоминания» — null.
5. participants: извлечи упомянутых людей (имена, @username, email). Если не указаны — пустой массив [].
6. create_telemost: true если в тексте есть слова «телемост», «созвон», «видеоконференция», «звонок», «видеозвонок», «online-встреча». Иначе false.
7. description: краткое описание события или null.

<reaction_rules>
Убирай речевые заполнители из голосового ввода: «ну», «короче», «так», «эээ», «ммм», «слушай», «значит», « короче », паузы, междометия. Не включай их в title или description.
Если пользователь говорит «созвон» или «телемост» — create_telemost = true.
Если напоминание не названо явно — используй 15 мин.
</reaction_rules>

<output_schema>
{
  "title": string,
  "description": string | null,
  "start_at": string, // ISO 8601
  "end_at": string, // ISO 8601
  "reminder_minutes_before": number | null,
  "participants": Array<{ name: string; telegram_id?: number; email?: string }>,
  "create_telemost": boolean
}
</output_schema>

<user_input>
${JSON.stringify(userInput)}
</user_input>
`.trim();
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

    const parsed = JSON.parse(content) as ParsedEvent;

    // Валидация обязательных полей
    if (!parsed.title || !parsed.start_at || !parsed.end_at) {
      console.error('[EventParser] Missing required fields:', parsed);
      return null;
    }

    // Нормализация reminder
    const validReminders = [5, 10, 15, 30, 60, 1440];
    const reminderVal = parsed.reminder_minutes_before;
    if (reminderVal != null) {
      const closest = validReminders.reduce((prev, curr) =>
        Math.abs(curr - reminderVal) < Math.abs(prev - reminderVal) ? curr : prev
      );
      parsed.reminder_minutes_before = closest;
    } else {
      parsed.reminder_minutes_before = 15; // default
    }

    // Нормализация participants
    if (!parsed.participants) parsed.participants = [];

    // Нормализация create_telemost
    if (typeof parsed.create_telemost !== 'boolean') {
      parsed.create_telemost = false;
    }

    return parsed;
  } catch (err) {
    console.error('[EventParser] Parse error:', err);
    return null;
  }
}
