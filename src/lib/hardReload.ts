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
 * false — переход не состоялся (все способы бросили). Это важно: гард по
 * сборке ставится только после состоявшейся перезагрузки, иначе неудачная
 * попытка блокировала бы восстановление навсегда.
 */
function navigate(url: string): boolean {
  try {
    window.location.replace(url);
    return true;
  } catch {
    /* пробуем следующий способ */
  }
  try {
    window.location.href = url;
    return true;
  } catch {
    /* пробуем следующий способ */
  }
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
 * Собрать текущее состояние бюджета: счётчик (URL + хранилище), гард по
 * сборке (хранилище + URL) и состояние окна (общее с inline-скриптом).
 */
function planReload(): ReloadPlan {
  const storage = safeStorage();
  const stored = readStoredCounter(storage);
  const fresh = parseFreshCounter(paramValue(FRESH_PARAM));
  const counter = mergeCounters(stored, {
    attempts: fresh?.attempts ?? 0,
    lastAt: fresh?.at ?? 0,
  });
  const state = getReloadWindowState(typeof window === 'undefined' ? null : window);
  return {
    storage,
    counter,
    guard: readStoredBuild(storage) ?? paramValue(BUILD_PARAM),
    initiated: state.initiated,
    serverBuild: state.serverBuild,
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
  const newGuard = opts.forBuild ?? plan.guard;
  const url = buildFreshUrl(currentHref(), now, next.attempts, newGuard);

  const state = getReloadWindowState(window);
  state.initiated = true;
  if (!navigate(url)) {
    state.initiated = false;
    return false;
  }
  // Счётчик и гард пишем ПОСЛЕ состоявшейся перезагрузки: гард, поставленный
  // до попытки, заблокировал бы восстановление навсегда. Если хранилище
  // недоступно, счётчик всё равно уедет в URL следующего документа.
  writeStoredCounter(plan.storage, next);
  writeStoredBuild(plan.storage, newGuard);
  return true;
}

/**
 * Автоматическая перезагрузка с общим бюджетом.
 *
 * Все механизмы (inline-скрипт в HTML, ErrorScreen) проходят через неё и
 * делят один бюджет: счётчик в URL + sessionStorage и флаг «в этом
 * документе уже перезагружались». Без общего бюджета каждый механизм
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
