// src/lib/hardReload.ts
// Перезагрузка страницы с обходом кэша документа.
//
// Сценарий «после деплоя»: устаревший клиент просит чанки, которых уже нет
// (404 → ошибка загрузки чанка). reload() без обхода кэша может снова
// отдать старый HTML из кэша WebView — и клиент уйдёт в цикл перезагрузок.
// Подробности и обоснование — в src/lib/reloadPolicy.ts.

import { BUILD_SHA } from './buildInfo';
import {
  BUILD_PARAM,
  FRESH_PARAM,
  buildFreshUrl,
  decideReload,
  getReloadWindowState,
  mergeCounters,
  parseFreshCounter,
  RELOAD_GUARD_TTL_MS,
  readStoredBuild,
  readStoredCounter,
  writeStoredBuild,
  writeStoredCounter,
  type ReloadCounter,
  type ReloadStorage,
} from './reloadPolicy';

/** sessionStorage может быть недоступен (приватный режим, ограничения WebView). */
function safeStorage(): ReloadStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function currentHref(): string {
  try {
    return window.location.href;
  } catch {
    return '';
  }
}

/** Значение search-параметра текущего адреса (null — нет или адрес нечитаем). */
function paramValue(name: string): string | null {
  try {
    const raw = new URL(currentHref()).searchParams.get(name);
    return raw ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Переход по URL.
 *
 * Порядок: `location.replace` → `location.assign` → (только для ручной
 * перезагрузки) `location.reload`.
 *
 * `location.reload()` НЕ меняет адрес, поэтому счётчик попыток (`_r`) в
 * следующий документ не поедет, а если sessionStorage недоступен — бюджет
 * потеряется и перезагрузка сможет зациклиться. Поэтому в автоматическом
 * режиме такой переход запрещён: лучше экран ошибки с ручной кнопкой, чем
 * петля. Ручная кнопка — исключение: там перезагрузку инициировал человек.
 *
 * false — переход не состоялся. Это важно: гард по сборке ставится только
 * после состоявшейся перезагрузки, иначе неудачная попытка блокировала бы
 * восстановление навсегда.
 */
function navigate(url: string, allowSameUrlReload: boolean): boolean {
  try {
    window.location.replace(url);
    return true;
  } catch {
    /* пробуем следующий способ */
  }
  try {
    window.location.assign(url);
    return true;
  } catch {
    /* пробуем следующий способ */
  }
  if (!allowSameUrlReload) return false;
  try {
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

interface ReloadPlan {
  storage: ReloadStorage | null;
  counter: ReloadCounter;
  guard: string | null;
  initiated: boolean;
  serverBuild: string | null;
}

/**
 * Собрать текущее состояние бюджета: счётчик (URL + хранилище + состояние
 * окна), гард по сборке (хранилище + URL) и состояние окна (общее с
 * inline-скриптом).
 */
function planReload(): ReloadPlan {
  const storage = safeStorage();
  const stored = readStoredCounter(storage);
  const fresh = parseFreshCounter(paramValue(FRESH_PARAM));
  const state = getReloadWindowState(typeof window === 'undefined' ? null : window);
  const serverBuild = state.serverBuild;
  const counter = mergeCounters(
    mergeCounters(stored, {
      attempts: fresh?.attempts ?? 0,
      lastAt: fresh?.at ?? 0,
    }),
    // Попытки этого документа: переживают SPA-переход, который уводит `_r`
    // из адресной строки (при недоступном хранилище счётчик иначе пропал бы).
    { attempts: state.attempts, lastAt: 0 },
  );
  // Запоминаем счётчик в состоянии окна: SPA-переход уводит `_r` из
  // адресной строки, а хранилище может быть недоступно — без этого бюджет
  // инцидента обнулился бы (D-8 ревью v2).
  state.attempts = counter.attempts;
  let guard = readStoredBuild(storage) ?? paramValue(BUILD_PARAM);
  // Срок жизни гарда: сразу после попытки повтор под ту же серверную сборку
  // бесполезен (его отдаёт тот же кэш), но через RELOAD_GUARD_TTL_MS он
  // истекает — иначе восстановление блокировалось бы навсегда и документ
  // остался бы чёрным (те же правила, что в inline-скрипте).
  // Возраст гарда — по общему времени последней попытки (URL + хранилище +
  // состояние окна): при недоступном хранилище гард иначе не истекал бы никогда
  // и блокировал бы восстановление навсегда (те же правила, что в скрипте).
  if (guard && counter.lastAt > 0 && Date.now() - counter.lastAt >= RELOAD_GUARD_TTL_MS) {
    guard = null;
  }
  // Снятие гарда (клиент на серверной сборке — восстановление состоялось)
  // делает inline-скрипт: он есть в каждом документе. React-путь дублировать
  // не должен — иначе решения двух путей разойдутся по таймингу (гард снят
  // синхронно здесь, но асинхронно там).
  return {
    storage,
    counter,
    guard,
    initiated: state.initiated,
    serverBuild,
  };
}

/**
 * Общая перезагрузка: решение — через decideReload, переход — с обходом
 * кэша, запись состояния — только после состоявшегося перехода.
 */
function performReload(now: number, opts: { force: boolean; forBuild?: string | null }): boolean {
  if (typeof window === 'undefined') return false;
  const plan = planReload();
  const decision = decideReload({
    counter: plan.counter,
    initiatedInDocument: plan.initiated,
    reloadedForBuild: plan.guard,
    serverBuild: plan.serverBuild,
    embeddedBuild: BUILD_SHA,
  });
  // Ручная перезагрузка пользователем лимиту не подчиняется: он сам решил.
  if (!decision.allow && !opts.force) return false;

  const next: ReloadCounter = { attempts: plan.counter.attempts + 1, lastAt: now };
  // Если известна серверная сборка, отличная от вшитой, — это деплой:
  // запоминаем её в гарде (как inline-скрипт), чтобы не перезагружаться
  // повторно под ту же сборку.
  const serverGuard = plan.serverBuild && plan.serverBuild !== BUILD_SHA ? plan.serverBuild : null;
  const newGuard = opts.forBuild !== undefined ? opts.forBuild : (serverGuard ?? plan.guard);
  const url = buildFreshUrl(currentHref(), now, next.attempts, newGuard);

  const state = getReloadWindowState(window);
  state.initiated = true;
  if (!navigate(url, opts.force)) {
    state.initiated = false;
    return false;
  }
  // Счётчик и гард пишем ПОСЛЕ состоявшейся перезагрузки: гард, поставленный
  // до попытки, заблокировал бы восстановление навсегда. Если хранилище
  // недоступно, счётчик всё равно уедет в URL следующего документа.
  state.attempts = next.attempts;
  writeStoredCounter(plan.storage, next);
  writeStoredBuild(plan.storage, newGuard);
  return true;
}

/**
 * Автоматическая перезагрузка с общим бюджетом.
 *
 * Все механизмы (inline-скрипт в HTML, ErrorScreen) проходят через неё и
 * делят один бюджет: счётчик в URL + sessionStorage + состоянии окна и флаг
 * «в этом документе уже перезагружались». Без общего бюджета каждый механизм
 * считал бы попытки отдельно, и одна поломка давала бы серию перезагрузок
 * подряд — это и выглядело как «приложение грузится несколько раз подряд».
 *
 * Возвращает false, если бюджет исчерпан: тогда показываем экран ошибки,
 * чтобы пользователь перезагрузил вручную.
 */
export function requestReload(now: number = Date.now()): boolean {
  return performReload(now, { force: false });
}

/**
 * Ручная перезагрузка (кнопка «Перезагрузить» на экране ошибки).
 *
 * Пользователь решил сам — лимит попыток не применяем, но попытку считаем,
 * чтобы автоматика не начала добавлять свои. Использует ту же обходную
 * ссылку (свежий URL), что и автоматика: обычный reload() может отдать из
 * кэша тот же устаревший документ.
 */
export function hardReload(now: number = Date.now()): boolean {
  return performReload(now, { force: true });
}
