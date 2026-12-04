// src/lib/bot/eventParser.ts — Парсинг события из текста/голоса для команды /event
// Системный промт убирает речевой мусор, извлекает структуру события.
//
// Цепочка провайдеров (обе в JSON mode):
//   1. NeuralDeep qwen3.6-35b-a3b-noreason — primary
//   2. Groq openai/gpt-oss-120b — fallback, если primary упал или вернул мусор
//
// Раньше здесь был прямой вызов Groq llama-3.3-70b-versatile. Модель удалена из
// поддержки Groq 2025-08-16 (см. шапку src/lib/ai/groq.ts), API отвечал 404,
// parseEventFromText возвращал null — и /event всегда отвечал «не удалось
// распознать событие». Тесты этого не ловили: сетевой вызов был замокан.

import { chatCompletion as chatNeuralDeep } from '../ai/neuralDeepHub';
import { chatCompletionGptOss } from '../ai/groq';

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

/** Провайдеры цепочки парсинга события, в порядке попыток. */
export type EventParseProvider = 'neuraldeep' | 'groq';

interface ChainStep {
  provider: EventParseProvider;
  status: 'success' | 'error';
  error?: string;
}

/** Порядок попыток: primary → fallback. */
const PROVIDER_CHAIN: readonly EventParseProvider[] = ['neuraldeep', 'groq'];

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
): Promise<{ parsed: ParsedEvent | null; error?: string }> {
  try {
    const raw =
      provider === 'neuraldeep'
        ? await chatNeuralDeep({ prompt, temperature: 0.1, max_tokens: 800 })
        : await chatCompletionGptOss({ prompt });

    if (!raw.trim()) {
      return { parsed: null, error: 'empty response' };
    }

    const parsed = normalizeParsedEvent(parseJsonContent(raw));
    return parsed
      ? { parsed }
      : { parsed: null, error: 'response is not a valid event' };
  } catch (err) {
    return { parsed: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Парсит текст события через LLM.
 *
 * Возвращает ParsedEvent или null, если ни один провайдер не дал валидного
 * события. null — это не «событие не распознано», а «не справились обе модели»:
 * хендлер в этом случае просит переформулировать.
 */
export async function parseEventFromText(
  userInput: string
): Promise<ParsedEvent | null> {
  const prompt = buildEventParsePrompt(userInput);
  const startedAt = performance.now();
  const chain: ChainStep[] = [];

  for (const provider of PROVIDER_CHAIN) {
    const { parsed, error } = await tryProvider(provider, prompt);

    if (parsed) {
      chain.push({ provider, status: 'success' });
      console.log(
        `[EventParser] provider_used: ${provider}, attempts_ms: ${Math.round(
          performance.now() - startedAt,
        )}, chain: ${chain.map((s) => `${s.provider}:${s.status}`).join(',')}`,
      );
      return parsed;
    }

    chain.push({ provider, status: 'error', error });
    console.error(`[EventParser] ${provider} failed:`, error);
  }

  console.error(
    `[EventParser] all providers failed, attempts_ms: ${Math.round(
      performance.now() - startedAt,
    )}, chain: ${chain.map((s) => `${s.provider}:${s.status}`).join(',')}`,
  );
  return null;
}
