// src/lib/reloadBootstrap.ts
// Скрипт восстановления после деплоя, встроенный прямо в HTML-документ.
//
// ПОЧЕМУ ОТДЕЛЬНО ОТ REACT-КОМПОНЕНТОВ:
// После деплоя Vercel удаляет чанки прежнего бандла. Старая вкладка просит
// их и получает 404 → «Failed to fetch dynamically imported module» →
// чёрный экран. Логика перезагрузки, жившая в компоненте (ErrorScreen,
// BuildWatcher), САМА лежит в таком чанке — то есть в момент поломки её
// уже нет, и перезагрузиться нечем.
//
// Поэтому здесь скрипт, который:
//  • попадает в HTML (HTML переживает деплой) и срабатывает ДО загрузки
//    чанков приложения;
//  • ловит ошибку загрузки чанка (событие 'error' на <script>) и
//    unhandledrejection с «ChunkLoadError»;
//  • сравнивает сборку, вшитую в HTML, с серверной (/api/build) и
//    перезагружает страницу с обходом кэша, если они разошлись.
//
// Счётчик попыток — общий с React-механизмами (sessionStorage), поэтому
// перезагрузка от «ошибки чанка» и от «разошедшейся сборки» не складываются
// в серию перезагрузок.
//
// Скрипт намеренно самодостаточный (никаких импортов): он выполняется
// раньше, чем загрузится бандл приложения.

import {
  FRESH_PARAM,
  RELOAD_AT_KEY,
  RELOAD_COUNT_KEY,
  RELOAD_FOR_BUILD_KEY,
  RELOAD_MAX_ATTEMPTS,
  RELOAD_MIN_GAP_MS,
} from './reloadPolicy';

/** Интервал опроса серверной сборки, мс. */
export const BUILD_CHECK_INTERVAL_MS = 60_000;

/**
 * Текст inline-скрипта.
 *
 * Параметры подставляются в тело скрипта — он должен быть самодостаточным.
 */
export function buildReloadBootstrapScript(buildSha: string): string {
  return `(function () {
  var BUILD = "${buildSha}";
  var KEY_AT = "${RELOAD_AT_KEY}";
  var KEY_N = "${RELOAD_COUNT_KEY}";
  var KEY_BUILD = "${RELOAD_FOR_BUILD_KEY}";
  var GAP = ${RELOAD_MIN_GAP_MS};
  var MAX = ${RELOAD_MAX_ATTEMPTS};
  var FRESH = "${FRESH_PARAM}";

  function store() {
    try { return window.sessionStorage; } catch (e) { return null; }
  }
  function readNum(key) {
    try {
      var s = store();
      if (!s) return 0;
      var v = parseInt(s.getItem(key) || "0", 10);
      return isNaN(v) ? 0 : v;
    } catch (e) { return 0; }
  }
  function readStr(key) {
    try {
      var s = store();
      return s ? s.getItem(key) : null;
    } catch (e) { return null; }
  }
  function write(key, value) {
    try {
      var s = store();
      if (s) s.setItem(key, value);
    } catch (e) {}
  }
  function mark() {
    write(KEY_AT, String(Date.now()));
    write(KEY_N, String(readNum(KEY_N) + 1));
  }
  // Не чаще, чем раз в GAP, и не больше MAX попыток за сессию.
  function budgetLeft() {
    if (readNum(KEY_N) >= MAX) return false;
    var last = readNum(KEY_AT);
    if (last && Date.now() - last < GAP) return false;
    return true;
  }
  function reload() {
    if (!budgetLeft()) return false;
    mark();
    try {
      var u = new URL(window.location.href);
      u.searchParams.set(FRESH, String(Date.now()));
      window.location.replace(u.toString());
    } catch (e) {
      try { window.location.reload(); } catch (e2) {}
    }
    return true;
  }
  function isChunkText(text) {
    return /ChunkLoadError|Loading chunk [\\w-]+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module/i.test(text || "");
  }
  // Чанк не загрузился: событие 'error' на самом <script>.
  // Ловим ТОЛЬКО JS-чанки: 404 картинки или шрифта перезагрузку не требует
  // (документ и бандл тут ни при чём).
  function onResourceError(event) {
    var t = event && event.target;
    if (!t) return;
    var src = t.src || t.href || "";
    if (src.indexOf("/_next/static/chunks/") !== -1) reload();
  }
  // Ошибка при динамическом импорте (Next.js: TypeError, текст про chunk).
  function onRejection(event) {
    var r = event && event.reason;
    var text = (r && (r.name || "")) + " " + (r && (r.message || ""));
    if (isChunkText(text)) reload();
  }
  window.addEventListener("error", onResourceError, true);
  window.addEventListener("unhandledrejection", onRejection);

  function checkBuild() {
    if (!BUILD || BUILD === "dev" || BUILD === "local") return;
    try {
      fetch("/api/build", { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || !d.build) return;
          if (d.build === BUILD) return;
          // Повторная перезагрузка на ту же сборку бессмысленна: если HTML
          // всё ещё старый, его отдаёт кэш, и второй заход ничего не изменит.
          // Именно из-за этого раньше получалась бесконечная перезагрузка.
          if (readStr(KEY_BUILD) === d.build) return;
          // Помечаем сборку ТОЛЬКО после успешной перезагрузки: иначе
          // неудачная попытка (исчерпан бюджет) заблокировала бы восстановление
          // навсегда.
          if (reload()) write(KEY_BUILD, d.build);
        })
        .catch(function () {});
    } catch (e) {}
  }
  checkBuild();
  setInterval(checkBuild, ${BUILD_CHECK_INTERVAL_MS});
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") checkBuild();
  });

  // Служебный параметр-антикэш не должен попадать в ссылки, которые
  // пользователь копирует из адресной строки.
  try {
    if (window.location.search && window.location.search.indexOf(FRESH + "=") !== -1) {
      var u2 = new URL(window.location.href);
      u2.searchParams.delete(FRESH);
      window.history.replaceState(null, "", u2.toString());
    }
  } catch (e) {}
})();`;
}
