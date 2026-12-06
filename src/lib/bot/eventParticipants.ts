// src/lib/bot/eventParticipants.ts — разрешение участников события.
//
// ЧИСТЫЙ модуль: ни Supabase, ни сети. Загрузка списка людей и описаний досок
// лежит в eventRoster.ts, чтобы тесты парсера не тянули клиент БД.
//
// Правило (то же, что у задач в parseAndPrepare.matchAssignee): модель знает
// только список людей и возвращает имя; решение принимает сервер точным
// сравнением. Ошибиться нельзя — максимум участник не добавится, и об этом
// честно сказано в карточке.

/** Человек из списка досок пользователя. */
export interface RosterPerson {
  /** profiles.id */
  profileId: string;
  /** workers.display_name — то, что возвращает модель. */
  displayName: string;
  /** profiles.telegram_id; null, если профиля нет (теоретически). */
  telegramId: number | null;
  /** Активное подключение календаря; null — календарь не подключён. */
  connectionId: string | null;
  /**
   * Имена досок, в которых состоит человек.
   *
   * Только для экрана «Мои коллеги»: парсер и `resolveParticipants` это поле
   * не читают, поэтому поведение бота от него не зависит. Необязательное —
   * чтобы тесты, собирающие `RosterPerson` руками, не обязаны его заполнять.
   */
  workspaceNames?: string[];
}

/** Описание доски — «кто есть кто», написанное владельцем. */
export interface RosterContext {
  workspaceName: string;
  context: string;
}

/** Доска пользователя: есть ли у неё описание «кто есть кто». */
export interface RosterBoard {
  name: string;
  hasContext: boolean;
}

export interface EventRoster {
  people: RosterPerson[];
  contexts: RosterContext[];
  /**
   * ВСЕ доски пользователя (в отличие от `contexts` — только с описанием).
   * Нужно экрану «Мои коллеги», чтобы показать, какие доски бот не поймёт.
   */
  boards?: RosterBoard[];
}

/**
 * Что произошло с упомянутым человеком.
 *
 * `invited` — человек есть в досках пользователя, ему уходит приглашение.
 * Календарь при этом не проверяется: подключит его участник сам, а приглашение
 * остаётся в силе (иначе человек без календаря никогда не узнал бы, что его
 * зовут). `not_found` — человек не состоит ни в одной доске пользователя.
 */
export type ParticipantOutcome =
  | { kind: 'invited'; person: RosterPerson; name: string }
  | { kind: 'not_found'; name: string };

/**
 * Имя для сравнения: без `@`, без регистра, без краёв.
 *
 * Модель может вернуть «@truebulat» или «TrueBulat» — это тот же человек.
 */
function normalizeName(value: string): string {
  return value.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Сопоставляет услышанные имена со списком людей.
 *
 * Возвращает по одному исходу на каждого упомянутого человека. Один и тот же
 * человек, названный дважды, попадает в результат один раз — иначе в его
 * календаре появились бы два одинаковых события.
 */
export function resolveParticipants(
  roster: EventRoster,
  names: readonly string[],
): ParticipantOutcome[] {
  const byName = new Map<string, RosterPerson>();
  for (const person of roster.people) {
    const key = normalizeName(person.displayName);
    // Первое совпадение побеждает: display_name у одного человека одинаков во
    // всех досках, а если разойдётся — выбор должен быть детерминированным.
    if (key && !byName.has(key)) byName.set(key, person);
  }

  const outcomes: ParticipantOutcome[] = [];
  const seen = new Set<string>();

  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;

    const key = normalizeName(name);
    if (seen.has(key)) continue;
    seen.add(key);

    const person = byName.get(key);
    if (!person) {
      outcomes.push({ kind: 'not_found', name });
      continue;
    }

    outcomes.push({ kind: 'invited', person, name: person.displayName });
  }

  return outcomes;
}

/**
 * Сколько символов описания одной доски уходит в промпт.
 *
 * Описания — единственный источник, по которому модель понимает «Булат» →
 * `truebulat`, поэтому убирать их нельзя. Но полные тексты досок раздували
 * промпт и замедляли разбор; 200 символов хватает на «кто есть кто».
 */
const MAX_CONTEXT_CHARS = 200;

/**
 * Блок контекста для промпта парсера.
 *
 * Пустая строка, если ни людей, ни описаний нет: тогда промпт остаётся
 * прежним, и модель вернёт имена как услышала — они честно попадут в
 * `not_found`.
 */
export function buildRosterPromptBlock(roster: EventRoster): string {
  const blocks: string[] = [];

  if (roster.people.length > 0) {
    blocks.push(
      'УЧАСТНИКИ (если человек упомянут — верни в participants.name ТОЧНО этот display_name):\n' +
        roster.people.map((p) => `- ${p.displayName}`).join('\n'),
    );
  }

  const contexts = roster.contexts
    .map((c) => c.context.trim())
    .filter((c) => c.length > 0);

  if (contexts.length > 0) {
    blocks.push(
      'ОПИСАНИЯ ДОСОК (кто есть кто — используй, чтобы понять, какого человека назвал пользователь):\n' +
        roster.contexts
          .map((c) => {
            const text =
              c.context.length > MAX_CONTEXT_CHARS
                ? `${c.context.slice(0, MAX_CONTEXT_CHARS - 1)}…`
                : c.context;
            return `[${c.workspaceName}] ${text}`;
          })
          .join('\n'),
    );
  }

  return blocks.join('\n\n');
}
