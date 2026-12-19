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
// БЮДЖЕТ (после ревью 2026-12-19) — ровно те же правила, что в
// src/lib/reloadPolicy.ts, откуда берутся все константы:
//  • счётчик попыток живёт в URL (`_r=<ts>.<n>`) И в sessionStorage;
//    URL переживает перезагрузку без хранилища ⇒ петля невозможна даже при
//    недоступном sessionStorage;
//  • внутри одного документа перезагрузка инициируется один раз;
//  • между документами — не больше RELOAD_MAX_ATTEMPTS;
//  • гард по сборке: если уже перезагружались ради текущей серверной сборки,
//    а клиент всё ещё не на ней — повтор не делаем (его отдаёт тот же кэш);
//  • через RELOAD_RESET_AFTER_MS тихой жизни бюджет восстанавливается.
//
// Скрипт намеренно самодостаточный (никаких импортов): он выполняется
// раньше, чем загрузится бандл приложения. Логика дублирует
// reloadPolicy.ts намеренно — она обязана пережить деплой, который удаляет
// чанки; паритет с reloadPolicy проверяется исполнением в
// tests/lib/reloadPolicy.test.ts.

import {
  BUILD_PARAM,
  FRESH_PARAM,
  RELOAD_AT_KEY,
  RELOAD_COUNT_KEY,
  RELOAD_FOR_BUILD_KEY,
  RELOAD_MAX_ATTEMPTS,
  RELOAD_RESET_AFTER_MS,
  RELOAD_STATE_KEY,
} from './reloadPolicy';

/** Интервал опроса серверной сборки, мс. */
const BUILD_CHECK_INTERVAL_MS = 60_000;

/**
 * Текст inline-скрипта.
 *
 * Параметры подставляются в тело скрипта — он должен быть самодостаточным.
 */
export function buildReloadBootstrapScript(buildSha: string): string {
  return `(function () {
  var FRESH = "${FRESH_PARAM}";
  var BUILD_PARAM = "${BUILD_PARAM}";
  var KEY_AT = "${RELOAD_AT_KEY}";
  var KEY_N = "${RELOAD_COUNT_KEY}";
  var KEY_BUILD = "${RELOAD_FOR_BUILD_KEY}";
  var STATE_KEY = "${RELOAD_STATE_KEY}";
  var MAX = ${RELOAD_MAX_ATTEMPTS};
  var RESET_AFTER = ${RELOAD_RESET_AFTER_MS};
  var BUILD = "${buildSha}";
  var CHUNK_RE = /ChunkLoadError|Loading chunk [\\w-]+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module/i;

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
      var v = s ? s.getItem(key) : null;
      return v || null;
    } catch (e) { return null; }
  }
  // false — хранилище недоступно: счётчик тогда уедет в URL.
  function write(key, value) {
    try {
      var s = store();
      if (!s) return false;
      s.setItem(key, value);
      return true;
    } catch (e) { return false; }
  }
  function state() {
    var s = window[STATE_KEY];
    if (!s || typeof s !== "object") {
      s = { initiated: false, serverBuild: null };
      try { window[STATE_KEY] = s; } catch (e) {}
    }
    return s;
  }
  function href() {
    try { return window.location.href; } catch (e) { return ""; }
  }
  function param(name) {
    try { return new URL(href()).searchParams.get(name); } catch (e) { return null; }
  }
  // Счётчик из URL: "_r=<ts>.<n>". Если части с номером попытки нет
  // (формат прежней версии) — попытка была, параметр ведь не сам по себе
  // появляется.
  function freshCounter() {
    var raw = param(FRESH);
    if (!raw) return { at: 0, attempts: 0 };
    var parts = raw.split(".");
    var at = parseInt(parts[0], 10);
    var n = parts.length > 1 ? parseInt(parts[1], 10) : 1;
    if (isNaN(at)) at = 0;
    if (isNaN(n)) n = 0;
    return { at: at, attempts: n };
  }
  function counter() {
    var f = freshCounter();
    return {
      attempts: Math.max(readNum(KEY_N), f.attempts),
      lastAt: Math.max(readNum(KEY_AT), f.at)
    };
  }
  // Гард: сборка, ради которой уже перезагружались.
  function guard() {
    return readStr(KEY_BUILD) || param(BUILD_PARAM);
  }
  function decide(c, g, server, embedded) {
    // Уже перезагружались в этом документе — второй раз не нужно.
    if (state().initiated) return false;
    // Бюджет инцидента исчерпан.
    if (c.attempts >= MAX) return false;
    // Уже перезагружались ради этой серверной сборки, а клиент всё ещё не
    // на ней: документ отдаёт тот же кэш, повтор ничего не изменит.
    if (g && server && g === server && g !== embedded) return false;
    return true;
  }
  function reload(forBuild) {
    var c = counter();
    var g = guard();
    var server = state().serverBuild;
    if (!decide(c, g, server, BUILD)) return false;
    var next = { attempts: c.attempts + 1, lastAt: Date.now() };
    var newGuard = forBuild || g;
    var u;
    try { u = new URL(href()); } catch (e) { return false; }
    u.searchParams.set(FRESH, String(next.lastAt) + "." + String(next.attempts));
    if (newGuard) u.searchParams.set(BUILD_PARAM, newGuard);
    else u.searchParams.delete(BUILD_PARAM);
    state().initiated = true;
    var ok = false;
    try {
      window.location.replace(u.toString());
      ok = true;
    } catch (e) {
      try {
        window.location.href = u.toString();
        ok = true;
      } catch (e2) {
        try { window.location.reload(); ok = true; } catch (e3) { ok = false; }
      }
    }
    // Переход не состоялся — гард и счётчик не трогаем: иначе неудачная
    // попытка заблокировала бы восстановление навсегда.
    if (!ok) {
      state().initiated = false;
      return false;
    }
    write(KEY_AT, String(next.lastAt));
    write(KEY_N, String(next.attempts));
    if (newGuard) write(KEY_BUILD, newGuard);
    return true;
  }
  function isChunkText(text) {
    return CHUNK_RE.test(text || "");
  }
  // Чанк не загрузился: событие 'error' на самом <script>.
  // Ловим ТОЛЬКО JS-чанки: 404 картинки или шрифта перезагрузку не требует
  // (документ и бандл тут ни при чём).
  function onResourceError(event) {
    var t = event && event.target;
    if (!t) return;
    var src = t.src || t.href || "";
    if (src.indexOf("/_next/static/chunks/") !== -1) reload(null);
  }
  // Ошибка при динамическом импорте (Next.js: TypeError, текст про chunk).
  function onRejection(event) {
    var r = event && event.reason;
    var text = (r && (r.name || "")) + " " + (r && (r.message || ""));
    if (isChunkText(text)) reload(null);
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
          state().serverBuild = d.build;
          if (d.build === BUILD) return;
          reload(d.build);
        })
        .catch(function () {});
    } catch (e) {}
  }
  checkBuild();
  setInterval(checkBuild, ${BUILD_CHECK_INTERVAL_MS});
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") checkBuild();
  });

  // Счётчик из URL переносим в хранилище и убираем служебные параметры из
  // адреса — но ТОЛЬКО если хранилище доступно. Иначе URL остаётся
  // единственным носителем счётчика, и без него бюджет петли исчез бы.
  (function persistAndClean() {
    var c = counter();
    var ok = write(KEY_AT, String(c.lastAt));
    if (!write(KEY_N, String(c.attempts))) ok = false;
    var g = guard();
    if (g) write(KEY_BUILD, g);
    if (!ok) return;
    try {
      var u = new URL(href());
      if (!u.searchParams.has(FRESH) && !u.searchParams.has(BUILD_PARAM)) return;
      u.searchParams.delete(FRESH);
      u.searchParams.delete(BUILD_PARAM);
      window.history.replaceState(null, "", u.toString());
    } catch (e) {}
  })();

  // Инцидент закрыт: документ живёт без перезагрузок — бюджет восстанавливаем,
  // иначе следующий деплой уже не смог бы перезагрузиться сам.
  setTimeout(function () {
    if (state().initiated) return;
    write(KEY_AT, "0");
    write(KEY_N, "0");
    try {
      var u = new URL(href());
      if (!u.searchParams.has(FRESH)) return;
      u.searchParams.delete(FRESH);
      window.history.replaceState(null, "", u.toString());
    } catch (e) {}
  }, RESET_AFTER);
})();`;
}
