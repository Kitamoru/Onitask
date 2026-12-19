// src/lib/hardReload.ts
// Перезагрузка страницы с обходом кэша документа.
//
// Речь про сценарий «после деплоя»: устаревший клиент просит чанги, которых
// уже нет (404 → ошибка загрузки чанка). reload() без обхода кэша может снова
// отдать старый HTML из кэша WebView — и клиент уйдёт в цикл перезагрузок.
// Подробности и обоснование — в src/lib/reloadPolicy.ts.

import { buildFreshUrl, stripFreshParam } from './reloadPolicy';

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
 * Убрать служебный параметр-антикэш из адресной строки после загрузки.
 *
 * Иначе он остаётся в URL до конца сессии и попадает в ссылки, которые
 * пользователь копирует.
 */
export function cleanFreshParam(): void {
  if (typeof window === 'undefined') return;
  try {
    const current = window.location.href;
    if (!current.includes('_r=')) return;
    window.history.replaceState(null, '', stripFreshParam(current));
  } catch {
    /* history недоступна — не критично */
  }
}
