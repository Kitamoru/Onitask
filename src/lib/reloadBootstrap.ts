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
//  • счётчик попыток живёт в URL (`_r=<ts>.<n>`), в sessionStorage и в
//    состоянии окна; URL переживает перезагрузку без хранилища ⇒ петля
//    невозможна даже при недоступном sessionStorage;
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
  CHUNK_ERROR_PATTERN,
  FRESH_PARAM,
  RELOAD_APP_MOUNTED_FLAG,
  RELOAD_AT_KEY,
  RELOAD_BOOT_FLAG,
  RELOAD_COUNT_KEY,
  RELOAD_FOR_BUILD_KEY,
  RELOAD_GUARD_TTL_MS,
  RELOAD_MAX_ATTEMPTS,
  RELOAD_READY_FLAG,
  RELOAD_RESET_AFTER_MS,
  RELOAD_STATE_KEY,
  RELOAD_WATCHDOG_MS,
} from './reloadPolicy';

/** Интервал опроса серверной сборки, мс. */
const BUILD_CHECK_INTERVAL_MS = 60_000;

/**
 * Текст inline-скрипта.
 *
 * Параметры подставляются в тело скрипта — он должен быть самодостаточным.
 * Значения вставляются через JSON.stringify, чтобы кавычки и обратные
 * слэши в сборке не сломали тело скрипта.
 */
export function buildReloadBootstrapScript(buildSha: string): string {
  return `(function () {
  // Скрипт должен быть идемпотентным: если он окажется в документе дважды,
  // получится две независимые системы перезагрузки (тот же класс дефекта,
  // что был в P0-1).
  if (window[${JSON.stringify(RELOAD_BOOT_FLAG)}]) return;
  window[${JSON.stringify(RELOAD_BOOT_FLAG)}] = true;

  var FRESH = ${JSON.stringify(FRESH_PARAM)};
  var BUILD_PARAM = ${JSON.stringify(BUILD_PARAM)};
  var KEY_AT = ${JSON.stringify(RELOAD_AT_KEY)};
  var KEY_N = ${JSON.stringify(RELOAD_COUNT_KEY)};
  var KEY_BUILD = ${JSON.stringify(RELOAD_FOR_BUILD_KEY)};
  var STATE_KEY = ${JSON.stringify(RELOAD_STATE_KEY)};
  var MAX = ${RELOAD_MAX_ATTEMPTS};
  var RESET_AFTER = ${RELOAD_RESET_AFTER_MS};
  var BUILD = ${JSON.stringify(buildSha)};
  var CHUNK_RE = new RegExp(${JSON.stringify(CHUNK_ERROR_PATTERN)}, "i");
  var READY_FLAG = ${JSON.stringify(RELOAD_READY_FLAG)};
  var MOUNTED_FLAG = ${JSON.stringify(RELOAD_APP_MOUNTED_FLAG)};
  var WATCHDOG = ${RELOAD_WATCHDOG_MS};
  var GUARD_TTL = ${RELOAD_GUARD_TTL_MS};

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
      s = { initiated: false, serverBuild: null, attempts: 0 };
      try { window[STATE_KEY] = s; } catch (e) {}
    }
    if (typeof s.attempts !== "number") s.attempts = 0;
    return s;
  }
  function href() {
    try { return window.location.href; } catch (e) { return ""; }
  }
  function param(name) {
    try { return new URL(href()).searchParams.get(name); } catch (e) { return null; }
  }
  // Счётчик из URL: "_r=<ts>.<n>". Разбор ровно такой же, как в
  // parseFreshCounter (reloadPolicy.ts): нечитаемое значение ⇒ попыток 0,
  // старый формат без номера попытки ⇒ попытка 1.
  function freshCounter() {
    var raw = param(FRESH);
    if (!raw) return { at: 0, attempts: 0 };
    var parts = raw.split(".");
    var at = parseInt(parts[0], 10);
    if (isNaN(at)) return { at: 0, attempts: 0 };
    var n = parts.length > 1 ? parseInt(parts[1], 10) : 1;
    if (isNaN(n)) return { at: 0, attempts: 0 };
    return { at: at, attempts: n };
  }
  function counter() {
    var f = freshCounter();
    return {
      attempts: Math.max(readNum(KEY_N), f.attempts, state().attempts),
      lastAt: Math.max(readNum(KEY_AT), f.at)
    };
  }
  // Гард: сборка, ради которой уже перезагружались.
  //
  // Срок жизни: сразу после попытки повтор запрещён (его отдаёт тот же
  // кэш), но через GUARD_TTL он истекает — иначе гард заблокировал бы
  // восстановление навсегда, и документ остался бы чёрным.
  function guard() {
    var g = readStr(KEY_BUILD) || param(BUILD_PARAM);
    if (!g) return null;
    // Возраст гарда — по времени последней попытки из ВСЕХ носителей (URL
    // «_r», хранилище, состояние окна), а не только из хранилища: если
    // sessionStorage недоступен (приватный режим, ограничения WebView), гард
    // иначе не истекал бы НИКОГДА и блокировал бы восстановление навсегда.
    var at = counter().lastAt;
    if (at > 0 && Date.now() - at >= GUARD_TTL) return null;
    return g;
  }
  // Отметил ли документ готовность приложения (поставил клиентский код).
  function ready() {
    try { return Boolean(window[READY_FLAG]); } catch (e) { return false; }
  }
  // Смонтировалось ли приложение (поставил клиентский код при монтировании).
  // Отличается от готовности: документ может быть живым, пока данные ещё
  // идут. Перезагружать такой документ бессмысленно - сервер тот же.
  function mounted() {
    try { return Boolean(window[MOUNTED_FLAG]); } catch (e) { return false; }
  }
  // Снять гард: клиент на серверной сборке — восстановление состоялось.
  // Иначе гард заблокировал бы восстановление при СЛЕДУЮЩЕМ инциденте
  // (клиент снова отстал) — документ остался бы чёрным навсегда.
  function clearGuard() {
    write(KEY_BUILD, "");
    try {
      var u = new URL(href());
      if (!u.searchParams.has(BUILD_PARAM)) return;
      u.searchParams.delete(BUILD_PARAM);
      window.history.replaceState(null, "", u.toString());
    } catch (e) {}
  }
  // Отчёт о состоянии клиента на сервер.
  //
  // Внутри Telegram WebView нет консоли, а логи Vercel видят только
  // серверные запросы — без этого отчёта мы не узнаем, что происходит у
  // пользователя (какая сборка у клиента, что сломалось, отрисовалось ли
  // приложение). Отчёт маленький и без персональных данных.
  // Идентификатор документа: по нему в логах видно, какие отчёты
  // принадлежат одному документу, а какие - другому. Нужен, потому что за
  // один запуск приложения грузятся ДВА документа (ФАКТ, логи Production
  // 20.12: два "boot" и два "board-paint" на одно открытие).
  var DOC_ID = Math.random().toString(36).slice(2, 10);
  // Тип навигации текущего документа: navigate (открытие), reload (перезагрузка),
  // back_forward (история). Плюс число редиректов и видимость в момент
  // старта: visibilityState = hidden означает невидимый (скрытый) WebView.
  function navInfo() {
    var info = { navType: null, path: null, vis: null, redirects: null, hashLen: null, hasTgInit: null };
    try {
      info.vis = document.visibilityState || null;
      info.path = (window.location && window.location.pathname) || null;
      // Фрагмент #tgWebAppData - в нём Telegram отдаёт initData. Если его нет
      // в адресе, то после перезагрузки SDK initData не даст.
      var hash = (window.location && window.location.hash) || "";
      info.hashLen = hash.length;
      info.hasTgInit = hash.indexOf("tgWebAppData") !== -1;
      var entries = (typeof performance !== "undefined" && performance.getEntriesByType)
        ? performance.getEntriesByType("navigation") : null;
      if (entries && entries.length) {
        info.navType = entries[0].type || null;
        info.redirects = (typeof entries[0].redirectCount === "number") ? entries[0].redirectCount : null;
      }
    } catch (e) {}
    return info;
  }
  // ИСТОРИЯ БРАУЗЕРА: кто её меняет и кто по ней ходит.
  // Второй документ приходит как back_forward, то есть кто-то идёт по истории.
  // Оборачиваем pushState/replaceState и слушаем popstate/hashchange: по ним
  // видно, создавал ли кто-то вторую запись истории и ходил ли по ней.
  var historyCalls = [];
  try {
    var h = window.history;
    if (h && typeof h.pushState === "function" && typeof h.replaceState === "function") {
      var origPush = h.pushState;
      var origReplace = h.replaceState;
      h.pushState = function (data, title, url) {
        try {
          historyCalls.push({
            m: "push",
            url: String(url).slice(0, 120),
            at: Date.now(),
            stack: String(new Error().stack || "").split("\\n").slice(1, 4).join(" | ").slice(0, 300)
          });
        } catch (e) {}
        return origPush.apply(h, arguments);
      };
      h.replaceState = function (data, title, url) {
        try {
          historyCalls.push({
            m: "replace",
            url: String(url).slice(0, 120),
            at: Date.now(),
            stack: String(new Error().stack || "").split("\\n").slice(1, 4).join(" | ").slice(0, 300)
          });
        } catch (e) {}
        return origReplace.apply(h, arguments);
      };
    }
  } catch (e) {}
  function historyLength() {
    try { return window.history.length; } catch (e) { return null; }
  }
  function historyTrace() {
    try { return historyCalls.slice(-5); } catch (e) { return []; }
  }
  window.addEventListener("popstate", function () {
    report("popstate", { doc: DOC_ID, len: historyLength(), sinceBootMs: Date.now() - BOOT_AT });
  });
  window.addEventListener("hashchange", function () {
    report("hashchange", { doc: DOC_ID, len: historyLength(), sinceBootMs: Date.now() - BOOT_AT });
  });

  // След клиентских переходов приложения (src/lib/navTrace.ts): по нему видно,
  // был ли наш собственный переход за мгновение до ухода документа.
  function navTrace() {
    try {
      var t = window["__onitask_nav_trace"];
      return Array.isArray(t) ? t.slice(-3) : [];
    } catch (e) { return []; }
  }
  // Состояние Telegram Web App в момент отчёта: полноэкранный режим - главный
  // кандидат на причину пересоздания WebView.
  function tgState() {
    try {
      var tg = window.Telegram && window.Telegram.WebApp;
      if (!tg) return null;
      return {
        isFullscreen: !!tg.isFullscreen,
        version: tg.version || null,
        expanded: !!tg.isExpanded
      };
    } catch (e) { return null; }
  }
  function currentPath() {
    try { return (window.location.pathname || "") + (window.location.search || ""); } catch (e) { return null; }
  }
  function referrer() {
    try { return document.referrer || null; } catch (e) { return null; }
  }

  function report(reason, extra) {
    try {
      var c = { attempts: 0, lastAt: 0 };
      try { c = counter(); } catch (e1) {}
      var payload = {
        reason: reason,
        build: BUILD,
        server: state().serverBuild,
        ready: ready(),
        at: Date.now(),
        fresh: param(FRESH),
        guard: guard(),
        attempt: c.attempts
      };
      if (reason === "boot") {
        var ni = navInfo();
        payload.navType = ni.navType;
        payload.path = ni.path;
        payload.vis = ni.vis;
        payload.redirects = ni.redirects;
        payload.hashLen = ni.hashLen;
        payload.hasTgInit = ni.hasTgInit;
        payload.doc = DOC_ID;
        payload.referrer = referrer();
        payload.nav = navTrace();
        payload.tg = tgState();
        payload.historyLen = historyLength();
        payload.history = historyTrace();
      }
      if (extra) {
        for (var key in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, key)) payload[key] = extra[key];
        }
      }
      var body = JSON.stringify(payload);
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        try {
          var blob = new Blob([body], { type: "application/json" });
          if (navigator.sendBeacon("/api/debug/boot", blob)) return;
        } catch (e) {}
      }
      fetch("/api/debug/boot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body,
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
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
  // Переход по URL. location.reload() НЕ меняет адрес ⇒ счётчик попыток
  // в следующий документ не поедет, а без хранилища бюджет потерялся бы
  // и перезагрузка могла бы зациклиться. Поэтому такой переход запрещён:
  // лучше экран ошибки с ручной кнопкой, чем петля.
  function navigate(url) {
    try { window.location.replace(url); return true; } catch (e) {}
    try { window.location.assign(url); return true; } catch (e) {}
    return false;
  }
  function reload(forBuild, cause) {
    var c = counter();
    var g = guard();
    var server = state().serverBuild;
    if (!decide(c, g, server, BUILD)) return false;
    // Отчёт ДО перехода: документ уйдёт, а причина перезагрузки нужна в логах.
    // Штатная перезагрузка «по сборке» раньше была немой — по логам было не
    // видно, что документ перезагрузился сам.
    report("reload", { cause: cause || "unknown", forBuild: forBuild || null, nextAttempt: c.attempts + 1 });
    var next = { attempts: c.attempts + 1, lastAt: Date.now() };
    var newGuard = forBuild || g;
    var u;
    try { u = new URL(href()); } catch (e) { return false; }
    u.searchParams.set(FRESH, String(next.lastAt) + "." + String(next.attempts));
    if (newGuard) u.searchParams.set(BUILD_PARAM, newGuard);
    else u.searchParams.delete(BUILD_PARAM);
    state().initiated = true;
    if (!navigate(u.toString())) {
      // Переход не состоялся — гард и счётчик не трогаем: иначе неудачная
      // попытка заблокировала бы восстановление навсегда.
      state().initiated = false;
      return false;
    }
    state().attempts = next.attempts;
    write(KEY_AT, String(next.lastAt));
    write(KEY_N, String(next.attempts));
    if (newGuard) write(KEY_BUILD, newGuard);
    return true;
  }
  // ЗДОРОВЫЙ документ: готов, перезагрузку не инициировал и не отстаёт от
  // серверной сборки. Только в таком документе инцидент считается закрытым.
  function healthy() {
    if (state().initiated) return false;
    if (!ready()) return false;
    var server = state().serverBuild;
    return server === null || server === BUILD;
  }

  // Ручная перезагрузка с кнопки запасного экрана: бюджет не применяем —
  // её инициировал человек.
  function manualReload() {
    var u;
    try { u = new URL(href()); } catch (e) {
      try { window.location.reload(); } catch (e2) {}
      return;
    }
    u.searchParams.set(FRESH, String(Date.now()) + "." + String(counter().attempts + 1));
    state().initiated = true;
    if (!navigate(u.toString())) {
      state().initiated = false;
      try { window.location.reload(); } catch (e3) {}
    }
  }

  // ЗАПАСНОЙ ЭКРАН. Документ сломан (чанк не пришёл, приложение не
  // смонтировалось), а перезагрузить его нельзя — бюджет исчерпан или гард
  // по сборке. Раньше в этом состоянии пользователь видел пустой тёмный
  // экран без единой надписи. Теперь — сообщение и кнопка: экран не может
  // быть «чёрным» ни при каком исходе.
  var fallbackShown = false;
  function showFallback(cause) {
    if (fallbackShown) return;
    if (ready() || mounted()) return;
    fallbackShown = true;
    report("fallback", { cause: cause || "unknown" });
    try {
      if (!document || !document.body || !document.createElement) return;
      var box = document.createElement("div");
      box.setAttribute("data-onitask-fallback", "1");
      box.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px;background:#0A0A0A;color:#FAFAFA;font-family:system-ui,sans-serif;text-align:center;";
      var title = document.createElement("div");
      title.textContent = "Не удалось загрузить приложение";
      title.style.cssText = "font-size:16px;font-weight:600;";
      var hint = document.createElement("div");
      hint.textContent = "Нажмите «Перезагрузить» — приложение запросит свежую версию.";
      hint.style.cssText = "font-size:13px;color:#8B8B8B;max-width:320px;";
      var button = document.createElement("button");
      button.textContent = "Перезагрузить";
      button.style.cssText = "padding:10px 18px;border-radius:10px;border:1px solid #2A2A2A;background:#141414;color:#FAFAFA;font-size:14px;cursor:pointer;";
      button.onclick = function () { manualReload(); };
      box.appendChild(title);
      box.appendChild(hint);
      box.appendChild(button);
      document.body.appendChild(box);
    } catch (e) {}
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
    if (src.indexOf("/_next/static/chunks/") !== -1) {
      report("chunk", { src: src });
      if (!reload(null, "chunk")) showFallback("chunk");
    }
  }
  // Ошибка при динамическом импорте (Next.js: TypeError, текст про chunk).
  function onRejection(event) {
    var r = event && event.reason;
    var text = (r && (r.name || "")) + " " + (r && (r.message || ""));
    if (isChunkText(text)) {
      report("rejection", { text: text.slice(0, 200) });
      if (!reload(null, "rejection")) showFallback("rejection");
    }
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
          if (d.build === BUILD) {
            // Клиент на серверной сборке — восстановление состоялось.
            clearGuard();
            return;
          }
          reload(d.build, "build");
        })
        .catch(function () {});
    } catch (e) {}
  }
  checkBuild();
  setInterval(checkBuild, ${BUILD_CHECK_INTERVAL_MS});
  // Момент старта документа: от него считаем, сколько экран был пустым.
  var BOOT_AT = Date.now();
  report("boot");

  // ТЕЛЕМЕТРИЯ УХОДА. Платформа (Telegram/ОС) может закрыть или перезагрузить
  // WebView сама — наш код об этом не знает, и в логах это выглядит как
  // «документ пришёл дважды, а мы ничего не перезагружали». Отчёт об уходе
  // отделяет наши перезагрузки (у них уже есть отчёт reload с причиной) от
  // чужих, инициированных платформой.
  var unloadReported = false;
  function reportUnload(cause) {
    if (unloadReported) return;
    // Наша собственная перезагрузка: её причина уже отправлена (reload).
    if (state().initiated) return;
    unloadReported = true;
    var vis = "unknown";
    try { vis = document.visibilityState || "unknown"; } catch (e) {}
    var ni = navInfo();
    report("unload", {
      cause: cause,
      visibility: vis,
      navType: ni.navType,
      doc: DOC_ID,
      path: currentPath(),
      referrer: referrer(),
      nav: navTrace(),
      tg: tgState(),
      historyLen: historyLength(),
      history: historyTrace(),
      sinceBootMs: Date.now() - BOOT_AT
    });
  }
  window.addEventListener("pagehide", function () { reportUnload("pagehide"); });
  // Восстановление из bfcache: документ не перезагружался, но и не выполнялся
  // заново. Отличаем его от новой загрузки - иначе «лишние документы» в логах
  // невозможно интерпретировать.
  window.addEventListener("pageshow", function (event) {
    if (event && event.persisted) report("bfcache", { doc: DOC_ID });
  });
  // Документ стал видимым, но приложение ещё НЕ смонтировалось - значит
  // пользователь смотрит на пустой (чёрный) экран. Это разные состояния, и
  // без отчёта они неразличимы: и загрузка доски, и сбой загрузки чанка
  // выглядят одинаково - «ничего не видно».
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    report("visible", {
      mounted: mounted(),
      ready: ready(),
      sinceBootMs: Date.now() - BOOT_AT
    });
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") reportUnload("hidden");
    if (document.visibilityState === "visible") checkBuild();
  });

  // Счётчик из URL переносим в хранилище и убираем служебные параметры из
  // адреса — но ТОЛЬКО если хранилище доступно. Иначе URL остаётся
  // единственным носителем счётчика, и без него бюджет петли исчез бы.
  (function persistAndClean() {
    var c = counter();
    // Запоминаем счётчик в состоянии окна: SPA-переход уводит параметр
    // _r из адресной строки, а хранилище может быть недоступно — без этого
    // бюджет инцидента обнулился бы (D-8 ревью v2).
    state().attempts = c.attempts;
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

  // Сторож: приложение не смонтировалось — значит документ не
  // отрисовался (протухший чанк, упавшее дерево). Такой документ сам себя
  // не починит: логика восстановления может быть как раз в удалённом чанке.
  // Перезагружаем его один раз, через общий бюджет.
  //
  // Проверка именно «смонтировалось», а не «готово»: живой документ с
  // медленной загрузкой (худшее время 61,5 с) перезагружать нельзя - сервер
  // отдаст то же самое, а пользователь получит ещё один лоадер.
  setTimeout(function () {
    if (mounted() || ready()) return;
    report("watchdog");
    if (!reload(null, "watchdog")) showFallback("watchdog");
  }, WATCHDOG);

  // Инцидент закрыт: документ живёт без перезагрузок — бюджет восстанавливаем,
  // иначе следующий деплой уже не смог бы перезагрузиться сам.
  setTimeout(function () {
    // Только в здоровом документе: приложение отметило готовность и клиент
    // не отстаёт от серверной сборки. Иначе каждый новый документ снова
    // «тихо ждал» бы 15 с и обнулял счётчик — сторож перезагружал бы
    // страницу бесконечно.
    if (!healthy()) return;
    state().attempts = 0;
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
