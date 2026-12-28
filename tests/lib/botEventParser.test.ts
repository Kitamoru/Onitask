// Тесты нормализации события (/event) — чистая функция без сети.
//
// Регрессии, которые эти тесты ловят:
//   1. «без напоминания» превращалось в 15 минут (null от модели нельзя
//      отличить от «не назвал» — поэтому модель отдаёт 0, а он превращается
//      в null, и триггер БД не планирует job);
//   2. end_at <= start_at — INSERT падал бы на триггере validate_calendar_times,
//      и событие не создавалось бы вообще;
//   3. participants приходили массивом мусора и ломали .map() в хендлере.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  normalizeParsedEvent,
  parseEventDeterministic,
  parseEventFromText,
} from '../../src/lib/bot/eventParser';

// Мокаем только транспорт (HTTP-клиенты провайдеров), но НЕ parseEventFromText:
// тесты вызывают реальную цепочку, поэтому смена модели/провайдера или потеря
// fallback-а их уронит. Раньше мокался весь eventParser — и продовый 404 на
// llama-3.3-70b-versatile проходил при зелёных тестах.
const mockNeuralDeep = vi.hoisted(() => vi.fn<any[], Promise<string>>());
const mockGptOss = vi.hoisted(() => vi.fn<any[], Promise<string>>());

vi.mock('../../src/lib/ai/neuralDeepHub', () => ({
  chatCompletion: (options: unknown) => mockNeuralDeep(options),
}));

vi.mock('../../src/lib/ai/groq', () => ({
  chatCompletionGptOss: (options: unknown) => mockGptOss(options),
}));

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

  it('описание от модели сохраняется как есть', () => {
    const parsed = normalizeParsedEvent({
      ...base,
      description: 'Обсудить смету и сроки',
    });
    expect(parsed?.description).toBe('Обсудить смету и сроки');
  });

  it('пустое описание от модели → null, а не пустая строка', () => {
    // Модель может вернуть '' или строку из пробелов вместо null: в календарь
    // и в карточку такое описание уходить не должно.
    expect(normalizeParsedEvent({ ...base, description: '' })?.description).toBeNull();
    expect(normalizeParsedEvent({ ...base, description: '   ' })?.description).toBeNull();
    expect(normalizeParsedEvent({ ...base, description: ' смету ' })?.description).toBe(
      'смету',
    );
  });

  it('фраза про напоминание не попадает в описание', () => {
    // «напомнить за пол часа» — это reminder_minutes_before, а не повестка:
    // в календаре и в карточке иначе появляется вторая «инструкция».
    expect(
      normalizeParsedEvent({
        ...base,
        description: 'Напомнить за пол часа',
        reminder_minutes_before: 30,
      })?.description,
    ).toBeNull();

    // Повестка при этом сохраняется.
    expect(
      normalizeParsedEvent({
        ...base,
        description: 'Обсудить смету, напомнить за пол часа',
      })?.description,
    ).toBe('Обсудить смету');

    expect(
      normalizeParsedEvent({
        ...base,
        description: 'Обсудить смету. Напомнить за час.',
      })?.description,
    ).toBe('Обсудить смету');

    // Отступ времени без глагола напоминания — тоже не повестка.
    expect(
      normalizeParsedEvent({ ...base, description: 'За 30 минут до начала' })
        ?.description,
    ).toBeNull();
  });

  it('повестка со временем внутри клаузы не вырезается', () => {
    // «обсудить за 30 минут» — это про встречу, а не про напоминание:
    // глагола напоминания в клаузе нет.
    expect(
      normalizeParsedEvent({
        ...base,
        description: 'Обсудить за 30 минут, что делать дальше',
      })?.description,
    ).toBe('Обсудить за 30 минут, что делать дальше');
  });

  it('обычное описание возвращается без изменений', () => {
    const description = 'Обсудить смету и сроки. Ссылку пришлёт позже.';
    expect(normalizeParsedEvent({ ...base, description })?.description).toBe(
      description,
    );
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

// ─── Часовой пояс ────────────────────────────────────────────────────────────
// Регрессия: модель отдаёт «наивное» время без смещения, `Date.parse` брал
// локальную зону рантайма (UTC на Vercel), и «в 3 часа дня» превращалось в
// 15:00 UTC = 18:00 МСК. Событие вставало на три часа позже, а напоминание
// приходило в 17:45 вместо 14:45.
//
// Зону рантайма в тесте закрепить нельзя: присваивание `process.env.TZ` внутри
// воркера vitest не меняет зону V8 (проверено пробой). На московской машине
// сломанный код даёт тот же инстант, что и исправленный, поэтому главная
// проверка смотрит на аргумент `Date.parse`: смещение обязано быть в строке.
describe('часовой пояс: время без смещения — московское', () => {
  it('наивное время разбирается со смещением +03:00, а не в зоне рантайма', () => {
    const parseSpy = vi.spyOn(Date, 'parse');

    const parsed = normalizeParsedEvent({
      ...base,
      start_at: '2026-12-01T15:00:00',
      end_at: '2026-12-01T16:00:00',
    });

    // Смещение в самой строке — то, что отличает исправленный разбор от «зоны
    // машины»: без него на московской машине результат совпал бы.
    expect(parseSpy).toHaveBeenCalledWith('2026-12-01T15:00:00+03:00');
    expect(parseSpy).toHaveBeenCalledWith('2026-12-01T16:00:00+03:00');
    expect(parsed?.start_at).toBe('2026-12-01T12:00:00.000Z');
    expect(parsed?.end_at).toBe('2026-12-01T13:00:00.000Z');

    parseSpy.mockRestore();
  });

  it('явное смещение +03:00 не сдвигается второй раз', () => {
    const parsed = normalizeParsedEvent({
      ...base,
      start_at: '2026-12-01T15:00:00+03:00',
      end_at: '2026-12-01T16:00:00+03:00',
    });

    expect(parsed?.start_at).toBe('2026-12-01T12:00:00.000Z');
  });

  it('Z-инстант остаётся как есть', () => {
    expect(normalizeParsedEvent(base)?.start_at).toBe('2026-12-01T15:00:00.000Z');
  });

  it('дата без времени — полночь по Москве', () => {
    const parsed = normalizeParsedEvent({
      ...base,
      start_at: '2026-12-01',
      end_at: '2026-12-01',
    });

    // 00:00 МСК = 21:00 UTC предыдущего дня. Дата без времени по спецификации
    // разбирается как UTC-полночь, поэтому этот случай от зоны машины не
    // зависит и ловит мутацию сам по себе.
    expect(parsed?.start_at).toBe('2026-11-30T21:00:00.000Z');
  });

  it('мусор вместо даты по-прежнему даёт null', () => {
    expect(normalizeParsedEvent({ ...base, start_at: 'не дата' })).toBeNull();
  });
});

describe('промпт: модель знает часовой пояс', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('в промпт уходит московское время со смещением +03:00', async () => {
    mockGptOss.mockResolvedValue(JSON.stringify(base));

    await parseEventFromText('завтра в 15:00 встреча');

    const { prompt } = mockGptOss.mock.calls[0][0] as { prompt: string };

    expect(prompt).toContain('Europe/Moscow');
    // «Сейчас» обязано приходить со смещением: с Z модель считала бы, что
    // сейчас UTC, и «завтра» могло бы оказаться чужим днём.
    expect(prompt).toMatch(/Current time: \d{4}-\d{2}-\d{2}T[\d:.]+\+03:00/);
  });
});

describe('промпт: качество текста события', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('запрещает сокращения, разрешает исправлять ослышки и не ограничивает title тремя–шестью словами', async () => {
    mockGptOss.mockResolvedValue(JSON.stringify(base));

    await parseEventFromText('завтра в 15:00 встреча с truebulat');

    const { prompt } = mockGptOss.mock.calls[0][0] as { prompt: string };

    // Старый жёсткий лимит «3–6 слов» провоцировал телеграфные обрезания.
    expect(prompt).not.toContain('3–6 слов');
    // Сокращения запрещены, ослышки STT исправляются без домысливания.
    expect(prompt).toContain('НЕ используй сокращения и аббревиатуры');
    expect(prompt).toContain('НЕ сокращай слова');
    expect(prompt).toContain('ошибки распознавания речи');
    expect(prompt).toContain('ничего не додумывай');
    // Точное имя из ростера для participants остаётся обязательным.
    expect(prompt).toContain('display_name ТОЧНО как в списке');
  });
});

// ─── Цепочка провайдеров ──────────────────────────────────────────────────────
// Регрессия, которую ловят эти тесты: parseEventFromText ходил напрямую в Groq
// на llama-3.3-70b-versatile (модель удалена 2025-08-16) → 404 → null →
// «не удалось распознать событие» в проде при зелёных тестах.
describe('parseEventFromText — цепочка Groq gpt-oss → NeuralDeep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Groq gpt-oss отвечает валидным JSON → fallback не вызывается', async () => {
    mockGptOss.mockResolvedValue(JSON.stringify(base));

    const parsed = await parseEventFromText('завтра в 15:00 встреча с Иваном');

    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(mockGptOss).toHaveBeenCalledTimes(1);
    expect(mockNeuralDeep).not.toHaveBeenCalled();
  });

  it('в промпт уходит пользовательский ввод', async () => {
    mockGptOss.mockResolvedValue(JSON.stringify(base));

    await parseEventFromText('созвон с Петром в 10 утра');

    const options = mockGptOss.mock.calls[0][0] as { prompt: string };
    expect(options.prompt).toContain('созвон с Петром в 10 утра');
  });

  it('Groq упал (404/сеть) → событие создаётся через NeuralDeep', async () => {
    mockGptOss.mockRejectedValue(new Error('Groq gpt-oss error 404: model not found'));
    mockNeuralDeep.mockResolvedValue(JSON.stringify(base));

    const parsed = await parseEventFromText('завтра в 15:00 встреча');

    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(mockNeuralDeep).toHaveBeenCalledTimes(1);
  });

  it('Groq вернул не-JSON → fallback', async () => {
    mockGptOss.mockResolvedValue('Извините, я не могу распознать это.');
    mockNeuralDeep.mockResolvedValue(JSON.stringify(base));

    const parsed = await parseEventFromText('завтра встреча');

    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(mockNeuralDeep).toHaveBeenCalledTimes(1);
  });

  it('Groq вернул JSON без обязательных полей → fallback', async () => {
    mockGptOss.mockResolvedValue(JSON.stringify({ title: '', start_at: '', end_at: '' }));
    mockNeuralDeep.mockResolvedValue(JSON.stringify(base));

    const parsed = await parseEventFromText('завтра встреча');

    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(mockNeuralDeep).toHaveBeenCalledTimes(1);
  });

  it('Groq вернул пустой content → fallback', async () => {
    mockGptOss.mockResolvedValue('   ');
    mockNeuralDeep.mockResolvedValue(JSON.stringify(base));

    const parsed = await parseEventFromText('завтра встреча');

    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(mockNeuralDeep).toHaveBeenCalledTimes(1);
  });

  it('markdown-обёртка вокруг JSON не роняет парсинг', async () => {
    mockGptOss.mockResolvedValue('```json\n' + JSON.stringify(base) + '\n```');

    const parsed = await parseEventFromText('завтра встреча');

    expect(parsed?.title).toBe('Встреча с Иваном');
    expect(mockNeuralDeep).not.toHaveBeenCalled();
  });

  it('оба провайдера упали → событие собирает детерминированный разбор', async () => {
    mockGptOss.mockRejectedValue(new Error('groq down'));
    mockNeuralDeep.mockRejectedValue(new Error('nd down'));

    const parsed = await parseEventFromText('завтра в 15:00 встреча');

    expect(parsed).not.toBeNull();
    expect(mockGptOss).toHaveBeenCalledTimes(1);
    expect(mockNeuralDeep).toHaveBeenCalledTimes(1);
  });

  it('обе модели упали и даты в тексте нет → null (хендлер просит переформулировать)', async () => {
    mockGptOss.mockRejectedValue(new Error('groq down'));
    mockNeuralDeep.mockRejectedValue(new Error('nd down'));

    await expect(parseEventFromText('просто поболтать')).resolves.toBeNull();
  });

  it('ответ fallback проходит ту же нормализацию (end_at <= start_at чинится)', async () => {
    mockGptOss.mockRejectedValue(new Error('groq down'));
    mockNeuralDeep.mockResolvedValue(
      JSON.stringify({ ...base, end_at: base.start_at, reminder_minutes_before: 0 }),
    );

    const parsed = await parseEventFromText('завтра встреча');

    expect(Date.parse(parsed!.end_at)).toBeGreaterThan(Date.parse(parsed!.start_at));
    expect(parsed?.reminder_minutes_before).toBeNull();
  });
});

// ─── Детерминированный fallback ───────────────────────────────────────────────
// Последняя ступень цепочки: срабатывает, когда обе модели отказали. Раньше в
// этом случае бот отвечал «не удалось распознать событие», хотя дата и время
// названы прямо в тексте.
describe('parseEventDeterministic', () => {
  // 15:00 МСК 6 декабря 2026.
  const now = new Date('2026-12-06T12:00:00Z');
  const roster = {
    people: [
      {
        profileId: 'p-bulat',
        displayName: 'truebulat',
        telegramId: 555,
        connectionId: 'conn-bulat',
      },
      {
        profileId: 'p-elena',
        displayName: 'elena_gordok',
        telegramId: 777,
        connectionId: null,
      },
    ],
    contexts: [],
  };

  it('«завтра в 15:00» → московское время следующего дня', () => {
    const parsed = parseEventDeterministic('завтра в 15:00 встреча с truebulat', roster, now);

    expect(parsed?.start_at).toBe('2026-12-07T12:00:00.000Z');
    expect(parsed?.end_at).toBe('2026-12-07T13:00:00.000Z');
  });

  it('время без даты — сегодня', () => {
    const parsed = parseEventDeterministic('в 18:30 звонок', roster, now);

    expect(parsed?.start_at).toBe('2026-12-06T15:30:00.000Z');
  });

  it('«в 2 часа» без уточнения — день, а не ночь', () => {
    // Пользователю неудобно говорить «в 14 часов» или «в 2 дня».
    const two = parseEventDeterministic('завтра в 2 часа встреча', roster, now);
    expect(two?.start_at).toBe('2026-12-07T11:00:00.000Z'); // 14:00 МСК

    const three = parseEventDeterministic('завтра в 3 часа встреча', roster, now);
    expect(three?.start_at).toBe('2026-12-07T12:00:00.000Z'); // 15:00 МСК

    const one = parseEventDeterministic('завтра в час встреча', roster, now);
    expect(one?.start_at).toBe('2026-12-07T10:00:00.000Z'); // 13:00 МСК
  });

  it('явное уточнение времени суток не сдвигается', () => {
    // 02:00 МСК 7 декабря = 23:00 UTC 6 декабря.
    expect(
      parseEventDeterministic('завтра в 2 часа ночи встреча', roster, now)?.start_at,
    ).toBe('2026-12-06T23:00:00.000Z');

    expect(
      parseEventDeterministic('завтра в 2 часа утра встреча', roster, now)?.start_at,
    ).toBe('2026-12-06T23:00:00.000Z');

    expect(
      parseEventDeterministic('завтра в 2 часа дня встреча', roster, now)?.start_at,
    ).toBe('2026-12-07T11:00:00.000Z'); // 14:00 МСК
  });

  it('«в 9 часов» без уточнения остаётся утром', () => {
    expect(
      parseEventDeterministic('завтра в 9 часов встреча', roster, now)?.start_at,
    ).toBe('2026-12-07T06:00:00.000Z'); // 09:00 МСК
  });

  it('«в 2:30» без уточнения — тоже день', () => {
    expect(
      parseEventDeterministic('завтра в 2:30 встреча', roster, now)?.start_at,
    ).toBe('2026-12-07T11:30:00.000Z'); // 14:30 МСК

    // Явное «ночи» сразу после времени уважаем.
    expect(
      parseEventDeterministic('завтра в 2:30 ночи встреча', roster, now)?.start_at,
    ).toBe('2026-12-06T23:30:00.000Z'); // 02:30 МСК 7-го

    expect(
      parseEventDeterministic('завтра в 2:30 дня встреча', roster, now)?.start_at,
    ).toBe('2026-12-07T11:30:00.000Z'); // 14:30 МСК

    // 8–12 и 13+ не сдвигаются.
    expect(
      parseEventDeterministic('завтра в 9:30 встреча', roster, now)?.start_at,
    ).toBe('2026-12-07T06:30:00.000Z'); // 09:30 МСК

    expect(
      parseEventDeterministic('завтра в 14:30 встреча', roster, now)?.start_at,
    ).toBe('2026-12-07T11:30:00.000Z'); // 14:30 МСК
  });

  it('участники находятся по вхождению display_name в текст', () => {
    const parsed = parseEventDeterministic(
      'созвон завтра в 10:00 с truebulat и elena_gordok',
      roster,
      now
    );

    expect(parsed?.participants.map((p) => p.name)).toEqual(['truebulat', 'elena_gordok']);
  });

  it('«без напоминания» → null, а не 15 минут', () => {
    const parsed = parseEventDeterministic('завтра в 10:00 без напоминания', roster, now);

    expect(parsed?.reminder_minutes_before).toBeNull();
  });

  it('«на 2 часа» задаёт длительность', () => {
    const parsed = parseEventDeterministic('завтра в 10:00 на 2 часа', roster, now);

    expect(Date.parse(parsed!.end_at) - Date.parse(parsed!.start_at)).toBe(
      2 * 60 * 60 * 1000
    );
  });

  it('слово «созвон» включает телемост', () => {
    const parsed = parseEventDeterministic('созвон завтра в 10:00', roster, now);

    expect(parsed?.create_telemost).toBe(true);
  });

  it('ни даты, ни времени → null: гадать нельзя', () => {
    expect(parseEventDeterministic('просто поболтать', roster, now)).toBeNull();
  });
});
