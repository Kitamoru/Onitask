// src/lib/hardReload.ts
// Перезагрузка страницы с обходом кэша документа.
//
// Речь про сценарий «после деплоя»: устаревший клиент просит чанги, которых
// уже нет (404 → ошибка загрузки чанка). reload() без обхода кэша может снова
// отдать старый HTML из кэша WebView — и клиент уйдёт в цикл перезагрузок.
// Подробности и обоснование — в src/lib/reloadPolicy.ts.

import {
  buildFreshUrl,
  markReloadAttempt,
  readReloadState,
  shouldReloadWithinWindow,
  type ReloadStorage,
} from './reloadPolicy';

/** sessionStorage может быть недоступен (приватный режим, ограничения WebView). */
function safeStorage(): ReloadStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Перезагрузить страницу так, чтобы документ точно не пришёл из кэша.
 *
 * replace, а не reload: адресная история не растёт (назад не уводит на
 * сломанный бандл).
 */
export function hardReload(now: number = Date.now()): void {
  if (typeof window === 'undefined') return;
  try {
    window.location.replace(buildFreshUrl(window.location.href, now));
  } catch {
    window.location.reload();
  }
}

/**
 * Перезагрузка с общим бюджетом попыток.
 *
 * Все механизмы (inline-скрипт в HTML, ErrorScreen) проходят через неё и
 * делят один счётчик в sessionStorage. Без общего счётчика каждый механизм
 * считал бы попытки отдельно, и одна поломка давала бы серию перезагрузок
 * подряд — это и выглядело как «приложение грузится несколько раз подряд».
 *
 * Возвращает false, если бюджет исчерпан: тогда показываем экран ошибки,
 * чтобы пользователь перезагрузил вручную.
 */
export function requestReload(now: number = Date.now()): boolean {
  if (typeof window === 'undefined') return false;
  const storage = safeStorage();
  const state = readReloadState(storage);
  if (!shouldReloadWithinWindow({ lastReloadAt: state.lastReloadAt, attempts: state.attempts, now })) {
    return false;
  }
  markReloadAttempt(storage, now);
  hardReload(now);
  return true;
}
