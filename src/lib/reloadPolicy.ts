// src/lib/reloadPolicy.ts
// Правила «перезагружать ли страницу» — отдельно от React и от inline-скрипта,
// чтобы их можно было проверить исполнением, а не чтением исходника.
//
// МОДЕЛЬ БЮДЖЕТА (после ревью 2026-12-19):
//  • Счётчик попыток живёт в ДВУХ местах: в URL (параметр `_r=<ts>.<n>`) и в
//    sessionStorage. URL переживает перезагрузку вообще без хранилища —
//    значит петля невозможна даже тогда, когда sessionStorage недоступен
//    (приватный режим, ограничения Telegram WebView). Прежняя реализация
//    держала счётчик только в sessionStorage, и при отказе хранилища
//    `budgetLeft()` всегда возвращал true ⇒ бесконечная перезагрузка.
//  • Внутри одного документа перезагрузка инициируется ОДИН раз (флаг
//    «уже перезагружались»): серия ошибок чанка не превращается в серию
//    перезагрузок.
//  • Между документами счётчик ограничен RELOAD_MAX_ATTEMPTS (3).
//  • «Гард по сборке»: если мы уже перезагружались ради текущей серверной
//    сборки и клиент всё ещё не на ней — повторная перезагрузка бесполезна
//    (её отдаёт тот же кэш), показываем экран ошибки с ручной кнопкой.
//  • Инцидент считается закрытым через RELOAD_RESET_AFTER_MS тихой жизни
//    документа ⇒ бюджет восстанавливается для следующего деплоя.

import { BUILD_SHA } from './buildInfo';

/**
 * Параметр-«антикэш» для перезагрузки.
 *
 * ПОЧЕМУ НЕ reload(): window.location.reload() перезапрашивает документ, но
 * WebView (Telegram TWA, встроенный браузер Android) может отдать из своего
 * кэша ТОТ ЖЕ устаревший HTML. Тогда приложение снова грузит старые чанки —
 * их уже удалили после деплоя (404 → «Failed to fetch dynamically imported
 * module») — и уходит в цикл перезагрузок: пользователь видит несколько
 * загрузок подряд и в итоге чёрный экран ошибки.
 *
 * Смена URL (новый search-параметр) — это другой ключ кэша браузера ⇒
 * документ запрашивается заново и клиент получает свежий бандл.
 *
 * Формат значения: `<ts>.<n>` — метка времени (уникальность ключа кэша) и
 * номер попытки (счётчик бюджета, который переживает перезагрузку без
 * всякого хранилища).
 */
export const FRESH_PARAM = '_r';

/**
 * Параметр с идентификатором серверной сборки, ради которой уже
 * перезагружались (гард от бесконечной петли на одном и том же кэше).
 */
export const BUILD_PARAM = '_rb';

/**
 * Ключи счётчика в sessionStorage. Второй носитель бюджета: переживает
 * уход со страницы, но может быть недоступен (приватный режим, WebView) —
 * поэтому основным носителем считается URL.
 */
export const RELOAD_AT_KEY = 'onitask:reload-at';
export const RELOAD_COUNT_KEY = 'onitask:reload-n';
export const RELOAD_FOR_BUILD_KEY = 'onitask:reload-for-build';

/** Максимум автоматических перезагрузок за один инцидент (защита от петли). */
export const RELOAD_MAX_ATTEMPTS = 3;

/**
 * Через сколько мс тихой жизни документа инцидент считается закрытым и
 * бюджет восстанавливается.
 *
 * Без этого счётчик жил бы всю сессию: после первого же сбоя приложение
 * больше никогда не смогло бы перезагрузиться само. 15 с — с запасом больше
 * времени загрузки страницы, но меньше времени, за которое пользователь
 * успеет нажать что-то ещё.
 */
export const RELOAD_RESET_AFTER_MS = 15_000;

/**
 * Ключ общего состояния в window.
 *
 * Inline-скрипт (в HTML) и React-механизм (ErrorScreen) работают в одном
 * окне и обязаны видеть одно и то же состояние: «перезагрузка в этом
 * документе уже инициирована» и «какая сборка сейчас на сервере».
 */
export const RELOAD_STATE_KEY = '__onitask_reload_state';

/**
 * Флаг «inline-скрипт уже выполнялся в этом документе».
 *
 * Скрипт самодостаточен и вставлен в документ напрямую. Если он попадёт в
 * документ дважды, получится две независимые системы перезагрузки — тот же
 * класс дефекта, что был в P0-1 (две системы вместо одной). Флаг делает
 * запуск идемпотентным.
 */
export const RELOAD_BOOT_FLAG = '__onitask_reload_bootstrap';

/**
 * Флаг «приложение отметило готовность к работе».
 *
 * Ставит клиентский код (AuthLoader — в момент, когда лоадер снят и интерфейс
 * уже отрисован). Нужен inline-скрипту: он живёт в HTML и не знает, отрисова-
 * лось ли приложение. По этому флагу сторож понимает, что документ здоров, и
 * восстанавливает бюджет перезагрузок; если флага нет — значит документ не
 * отрисовался (протухший чанк, упавшее дерево, зависшая авторизация).
 */
export const RELOAD_READY_FLAG = '__onitask_app_ready';

/**
 * Флаг «приложение смонтировалось».
 *
 * Ставится клиентским кодом при монтировании дерева React. Отличается от
 * `RELOAD_READY_FLAG` (готовность = пришли авторизация и данные): сторож
 * перезагрузки должен знать, что документ ЖИВ, а не что данные успели.
 * Иначе на медленной сети сторож перезагружал бы живого пользователя
 * (худшее время загрузки 61,5 с > прежнего порога 20 с).
 */
export const RELOAD_APP_MOUNTED_FLAG = '__onitask_app_mounted';

/**
 * Через сколько мс документ, в котором приложение так и не смонтировалось,
 * считается сломанным.
 *
 * 20 с — с запасом: AuthLoader снимает лоадер максимум через 10 с (safety
 * fallback), плюс время на медленную сеть. Такой документ сам себя не
 * починит — его надо перезагрузить.
 */
export const RELOAD_WATCHDOG_MS = 45_000;

/**
 * Сколько живёт гард по сборке.
 *
 * Гард отвечает на вопрос «повторная перезагрузка под ту же серверную сборку
 * имеет смысл?». Сразу после попытки — нет (её отдаёт тот же кэш), но через
 * минуту кэш WebView мог обновиться, и повтор уже полезен. Без срока жизни
 * гард блокировал бы восстановление навсегда: документ остался бы чёрным.
 */
export const RELOAD_GUARD_TTL_MS = 60_000;

/**
 * Шаблон распознавания ошибки загрузки чанка.
 *
 * Живёт здесь, а не дублируется текстом: inline-скрипт подставляет его в
 * себя через RegExp, поэтому копии не могут разойтись (D-4 ревью v2).
 */
export const CHUNK_ERROR_PATTERN =
  'ChunkLoadError|Loading chunk [\\w-]+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module';

/** Минимальный интерфейс sessionStorage, нужный правилам. */
export interface ReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Счётчик попыток перезагрузки в текущем инциденте. */
export interface ReloadCounter {
  /** Сколько перезагрузок уже было. */
  attempts: number;
  /** Момент последней перезагрузки (мс), 0 — если перезагрузок не было. */
  lastAt: number;
}

/** Счётчик, разобранный из URL-параметра-«антикэша». */
export interface FreshCounter {
  /** Метка времени попытки (мс) — она же даёт уникальность ключа кэша. */
  at: number;
  /** Номер попытки. */
  attempts: number;
}

/** Состояние окна: общее для inline-скрипта и React-механизма. */
export interface ReloadWindowState {
  /** Перезагрузка уже инициирована в этом документе. */
  initiated: boolean;
  /** Последняя известная серверная сборка (null — ещё не знаем). */
  serverBuild: string | null;
  /**
   * Попытки, сделанные в этом документе.
   *
   * Нужны для SPA-переходов: внутренняя ссылка меняет адрес и обычно уводит
   * `_r` из адресной строки, а если sessionStorage недоступен, счётчик был бы
   * потерян — бюджет инцидента обнулился бы и «3 попытки» перестали бы быть
   * пределом (D-8 ревью v2). Состояние окна переживает такие переходы.
   */
  attempts: number;
}

/**
 * Разобрать значение параметра-«антикэша» (`<ts>.<n>`).
 *
 * Если части с номером попытки нет (формат прежней версии) — считаем, что
 * попытка была: параметр в URL появляется только при перезагрузке.
 */
export function parseFreshCounter(raw: string | null | undefined): FreshCounter | null {
  if (!raw) return null;
  const parts = raw.split('.');
  const at = Number.parseInt(parts[0] ?? '', 10);
  const attempts = parts.length > 1 ? Number.parseInt(parts[1] ?? '', 10) : 1;
  if (!Number.isFinite(at) || !Number.isFinite(attempts)) return null;
  return { at, attempts };
}

/** Собрать значение параметра-«антикэша» из метки времени и номера попытки. */
export function formatFreshCounter(at: number, attempts: number): string {
  return `${at}.${attempts}`;
}

/**
 * Объединить два источника счётчика (URL и хранилище).
 *
 * Берём максимум: источники могут расходиться (URL обновляется при каждой
 * перезагрузке, хранилище может быть недоступно или обрезанным), и занижать
 * счётчик опаснее — это вернуло бы бесконечную петлю.
 */
export function mergeCounters(a: ReloadCounter, b: ReloadCounter): ReloadCounter {
  return {
    attempts: Math.max(a.attempts, b.attempts),
    lastAt: Math.max(a.lastAt, b.lastAt),
  };
}

/** Прочитать счётчик из хранилища. Недоступное хранилище — нулевой счётчик. */
export function readStoredCounter(storage: ReloadStorage | null | undefined): ReloadCounter {
  try {
    const attempts = Number(storage?.getItem(RELOAD_COUNT_KEY) ?? 0);
    const lastAt = Number(storage?.getItem(RELOAD_AT_KEY) ?? 0);
    return {
      attempts: Number.isFinite(attempts) ? attempts : 0,
      lastAt: Number.isFinite(lastAt) ? lastAt : 0,
    };
  } catch {
    return { attempts: 0, lastAt: 0 };
  }
}

/**
 * Записать счётчик в хранилище.
 *
 * false — хранилище недоступно. Это не ошибка: счётчик в этом случае уедет
 * в URL следующего документа.
 */
export function writeStoredCounter(
  storage: ReloadStorage | null | undefined,
  counter: ReloadCounter,
): boolean {
  try {
    if (!storage) return false;
    storage.setItem(RELOAD_AT_KEY, String(counter.lastAt));
    storage.setItem(RELOAD_COUNT_KEY, String(counter.attempts));
    return true;
  } catch {
    return false;
  }
}

/** Прочитать гард по сборке из хранилища. */
export function readStoredBuild(storage: ReloadStorage | null | undefined): string | null {
  try {
    const value = storage?.getItem(RELOAD_FOR_BUILD_KEY);
    return value ? value : null;
  } catch {
    return null;
  }
}

/**
 * Записать гард по сборке в хранилище.
 *
 * Пустая строка — сброс гарда (значение читается как отсутствие).
 */
export function writeStoredBuild(
  storage: ReloadStorage | null | undefined,
  build: string | null,
): boolean {
  try {
    if (!storage) return false;
    storage.setItem(RELOAD_FOR_BUILD_KEY, build ?? '');
    return true;
  } catch {
    return false;
  }
}

/** Причина отказа в перезагрузке. */
export type ReloadDenyReason = 'already-initiated' | 'max-attempts' | 'same-build';

/** Решение о перезагрузке. */
export interface ReloadDecision {
  /** Разрешена ли перезагрузка. */
  allow: boolean;
  /** Почему отказали (при allow === true — 'ok'). */
  reason: 'ok' | ReloadDenyReason;
  /** Счётчик попыток на момент решения. */
  attempts: number;
}

/**
 * ЕДИНАЯ функция решения «перезагружать ли».
 *
 * Её зовут и проверка сборки (checkBuild), и обработчик ошибки загрузки
 * чанка — раньше эти пути решали по-разному, и гард по сборке работал
 * только для одного из них.
 *
 * Отказ в трёх случаях:
 *  — 'already-initiated': в этом документе уже инициирована перезагрузка,
 *    значит вторая не нужна (иначе серия перезагрузок подряд);
 *  — 'max-attempts': бюджет инцидента исчерпан — показываем экран ошибки,
 *    пользователь перезагрузит вручную;
 *  — 'same-build': мы уже перезагружались ради этой серверной сборки, а
 *    клиент всё ещё не на ней ⇒ документ отдаёт тот же кэш, повтор ничего
 *    не изменит.
 */
export function decideReload(args: {
  /** Счётчик попыток (объединённый из URL и хранилища). */
  counter: ReloadCounter;
  /** Перезагрузка уже инициирована в этом документе? */
  initiatedInDocument?: boolean;
  /** Сборка, ради которой уже перезагружались (гард). */
  reloadedForBuild?: string | null;
  /** Текущая серверная сборка (null — ещё не знаем). */
  serverBuild?: string | null;
  /** Сборка, вшитая в текущий документ/бандл клиента. */
  embeddedBuild?: string | null;
  /** Лимит попыток (по умолчанию RELOAD_MAX_ATTEMPTS). */
  maxAttempts?: number;
}): ReloadDecision {
  const max = args.maxAttempts ?? RELOAD_MAX_ATTEMPTS;
  const attempts = Math.max(0, Math.trunc(Number(args.counter?.attempts ?? 0)));
  if (args.initiatedInDocument) {
    return { allow: false, reason: 'already-initiated', attempts };
  }
  if (attempts >= max) {
    return { allow: false, reason: 'max-attempts', attempts };
  }
  const guard = args.reloadedForBuild ?? null;
  const server = args.serverBuild ?? null;
  const embedded = args.embeddedBuild ?? null;
  // Гард активен, только пока клиент НЕ на той сборке, ради которой
  // перезагружались: если клиент уже на ней — восстановление состоялось и
  // гард больше не нужен (иначе он заблокировал бы перезагрузку при
  // следующем сбое уже на свежей сборке).
  // Гард активен и пока серверная сборка неизвестна (после перезагрузки под
  // ту же сборку клиент всё ещё на старом бандле). Если сервер уже сообщил
  // ДРУГУЮ сборку — это новый деплой, гард его не блокирует.
  if (guard && guard !== embedded && (!server || guard === server)) {
    return { allow: false, reason: 'same-build', attempts };
  }
  return { allow: true, reason: 'ok', attempts };
}

/**
 * URL с параметром-«антикэшем»: гарантированно новый ключ кэша + перенос
 * счётчика и гарда в следующий документ.
 */
export function buildFreshUrl(
  href: string,
  now: number,
  attempts: number,
  build?: string | null,
): string {
  const url = new URL(href);
  url.searchParams.set(FRESH_PARAM, formatFreshCounter(now, attempts));
  if (build) url.searchParams.set(BUILD_PARAM, build);
  else url.searchParams.delete(BUILD_PARAM);
  return url.toString();
}

/** Убрать служебные параметры перезагрузки из адреса. */
export function stripReloadParams(href: string): string {
  const url = new URL(href);
  url.searchParams.delete(FRESH_PARAM);
  url.searchParams.delete(BUILD_PARAM);
  return url.toString();
}

/**
 * Состояние окна: общее для inline-скрипта и React-механизма.
 *
 * Создаётся при первом обращении и кладётся в window под RELOAD_STATE_KEY.
 */
export function getReloadWindowState(win: unknown): ReloadWindowState {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return { initiated: false, serverBuild: null, attempts: 0 };
  const existing = w[RELOAD_STATE_KEY] as ReloadWindowState | undefined;
  if (existing && typeof existing === 'object') {
    // Состояние могло быть создано прошлой версией скрипта — дополняем его.
    if (typeof existing.attempts !== 'number') existing.attempts = 0;
    return existing;
  }
  const state: ReloadWindowState = { initiated: false, serverBuild: null, attempts: 0 };
  try {
    w[RELOAD_STATE_KEY] = state;
  } catch {
    /* окно заморожено — вернём локальное состояние */
  }
  return state;
}

/**
 * Ошибка загрузки чанка — признак устаревшего бандла.
 *
 * Next.js при удалённом чанке отдаёт TypeError с текстом «Failed to fetch
 * dynamically imported module», в dev — ChunkLoadError.
 */
export function isChunkLoadError(error: { name?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const text = `${error.name ?? ''} ${error.message ?? ''}`;
  return new RegExp(CHUNK_ERROR_PATTERN, 'i').test(text);
}

/**
 * Пометить окно как «приложение готово к работе».
 *
 * Ставится клиентским кодом, когда интерфейс отрисован. Inline-скрипт читает
 * этот флаг, чтобы отличить здоровый документ от неотрисованного.
 */
/**
 * Можно ли считать инцидент закрытым и восстановить бюджет перезагрузок.
 *
 * Раньше бюджет восстанавливался только таймером «документ прожил 15 с и
 * отметил готовность». ФАКТ (логи Production 21.12.2026): документ уходит с
 * экрана через 0,3-2,5 с после готовности (pagehide при visibility=visible,
 * без нашей перезагрузки) — то есть таймер не срабатывал НИКОГДА, бюджет
 * не восстанавливался, и после трёх попыток автоматическое восстановление
 * отключалось навсегда.
 *
 * Теперь инцидент закрывается самим фактом готовности документа, но только
 * если клиент не отстаёт от серверной сборки: документ на старом бандле
 * «здоров» лишь до следующей проверки сборки, и восстановленный бюджет дал
 * бы петлю перезагрузок.
 */
export function shouldRestoreBudget(args: {
  ready: boolean;
  initiated: boolean;
  serverBuild: string | null;
  embeddedBuild: string | null;
}): boolean {
  if (!args.ready || args.initiated) return false;
  const server = args.serverBuild ?? null;
  const embedded = args.embeddedBuild ?? null;
  // Серверная сборка ещё не известна — считаем, что клиент не отстал:
  // проверка сборки уходит сразу при старте документа.
  if (server === null) return true;
  return server === embedded;
}

/**
 * Восстановить бюджет перезагрузок: счётчик попыток, гард по сборке и
 * служебные параметры адреса.
 *
 * Вызывается из markAppReady — то есть в момент, когда интерфейс уже на
 * экране. Возвращает false, если бюджет восстанавливать нельзя (документ
 * инициировал перезагрузку или клиент отстаёт от серверной сборки).
 */
export function restoreReloadBudget(win: unknown): boolean {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return false;
  const state = getReloadWindowState(w);
  if (
    !shouldRestoreBudget({
      ready: true,
      initiated: state.initiated,
      serverBuild: state.serverBuild,
      embeddedBuild: BUILD_SHA,
    })
  ) {
    return false;
  }
  state.attempts = 0;
  let storage: ReloadStorage | null = null;
  try {
    storage = (w.sessionStorage as ReloadStorage) ?? null;
  } catch {
    storage = null;
  }
  writeStoredCounter(storage, { attempts: 0, lastAt: 0 });
  writeStoredBuild(storage, null);
  try {
    const history = w.history as
      | { replaceState?: (data: unknown, title: string, url: string) => void }
      | undefined;
    const href = (w.location as { href?: string } | undefined)?.href;
    if (history?.replaceState && typeof href === 'string') {
      const url = new URL(href);
      if (url.searchParams.has(FRESH_PARAM) || url.searchParams.has(BUILD_PARAM)) {
        url.searchParams.delete(FRESH_PARAM);
        url.searchParams.delete(BUILD_PARAM);
        history.replaceState(null, '', url.toString());
      }
    }
  } catch {
    /* адрес не критичен — счётчик уже сброшен в хранилище */
  }
  return true;
}

export function markAppReady(win: unknown, extra?: Record<string, unknown>): void {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return;
  try {
    w[RELOAD_READY_FLAG] = true;
  } catch {
    /* окно заморожено — отметить нечем */
    return;
  }
  // Документ здоров — инцидент закрыт, бюджет восстанавливаем сразу, а не
  // по таймеру «прожил 15 с» (который при подмене документа не срабатывал).
  restoreReloadBudget(w);
  reportReady(w, extra);
}

/**
 * Отчёт на сервер: приложение отрисовалось.
 *
 * Вместе с отчётом «boot» (его шлёт inline-скрипт из HTML) это даёт полную
 * картину без участия пользователя: есть «boot», но нет «ready» — значит
 * документ не нарисовал интерфейс (чёрный экран), и это видно прямо в логах
 * Vercel. Отчёт маленький и без персональных данных.
 */
function reportReady(win: Record<string, unknown>, extra?: Record<string, unknown>): void {
  try {
    const state = win[RELOAD_STATE_KEY] as ReloadWindowState | undefined;
    const payload: Record<string, unknown> = {
      reason: 'ready',
      build: BUILD_SHA,
      server: state?.serverBuild ?? null,
      ready: true,
      at: Date.now(),
    };
    // Дополнительные поля отчёта (волна В0: замеры загрузки доски).
    if (extra) {
      for (const key in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, key)) payload[key] = extra[key];
      }
    }
    const fetchFn = win.fetch as ((input: string, init?: unknown) => unknown) | undefined;
    if (typeof fetchFn !== 'function') return;
    const request = fetchFn.call(win, '/api/debug/boot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    if (request && typeof (request as Promise<unknown>).catch === 'function') {
      (request as Promise<unknown>).catch(() => {});
    }
  } catch {
    /* отчёт не критичен — его отсутствие ничего не ломает */
  }
}

/** Отметил ли документ готовность приложения. */
export function isAppReady(win: unknown): boolean {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return false;
  return Boolean(w[RELOAD_READY_FLAG]);
}

/** Пометить документ как «приложение смонтировалось». */
export function markAppMounted(win: unknown): void {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return;
  try {
    w[RELOAD_APP_MOUNTED_FLAG] = true;
  } catch {
    /* окно заморожено — отметить нечем */
  }
}

/** Смонтировалось ли приложение в этом документе. */
export function isAppMounted(win: unknown): boolean {
  const w = win as Record<string, unknown> | null | undefined;
  if (!w) return false;
  return Boolean(w[RELOAD_APP_MOUNTED_FLAG]);
}

export interface AppReadyDecision {
  /** Снять ли глобальный лоадер. */
  hideLoader: boolean;
  /** Отметить ли документ готовым (поставить RELOAD_READY_FLAG). */
  markReady: boolean;
}

/**
 * Решение AuthLoader: снимать ли лоадер и отмечать ли документ готовым.
 *
 *  authSettled  — авторизация завершилась (успех или ошибка);
 *  dataSettled  — первая загрузка доски завершилась (успех, ошибка, пусто);
 *  fallbackFired — сработал safety-fallback: лоадер снят «на всякий случай»,
 *                  приложение при этом может быть ещё не готово.
 *
 * Важно: fallback НЕ блокирует отметку готовности. Раньше он выставлял тот же
 * флаг, что и нормальный путь, и документ, не ставший готовым за 10 с, уже
 * никогда не отмечался ⇒ сторож inline-скрипта перезагружал живой документ
 * (до 3 раз), а доска так и не появлялась. Теперь fallback только снимает
 * лоадер, а готовность по-прежнему можно отметить, когда авторизация и данные
 * дойдут.
 */
export function decideAppReady(args: {
  authSettled: boolean;
  dataSettled: boolean;
  /**
   * В сторе уже есть данные (например, доска нарисована из снимка) - тогда
   * оверлей снимать рано: пользователь уже видит доску, а сеть её обновит.
   */
  hasBoardData?: boolean;
  fallbackFired: boolean;
}): AppReadyDecision {
  const settled = args.authSettled && (args.dataSettled || Boolean(args.hasBoardData));
  return { hideLoader: settled || args.fallbackFired, markReady: settled };
}
