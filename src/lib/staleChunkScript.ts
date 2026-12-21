// src/lib/staleChunkScript.ts
// Скрипт, который отдаётся вместо чанка, удалённого деплоем.
//
// Зачем: документ, открытый в WebView ДО деплоя, ссылается на чанки, которых
// больше нет. Логики восстановления внутри такого документа может вообще не
// быть (например, он открыт до появления inline-скрипта), и приложение
// остаётся с чёрным экраном. Поэтому сервер на пропавший чанк отдаёт не 404,
// а этот скрипт: он перезагружает страницу по свежему адресу, и документ
// заменяется свежим.
//
// Скрипт самодостаточен: он должен работать и в документе, открытом до
// появления любого фикса, поэтому не зависит ни от чего в приложении.
//
// БЮДЖЕТ — ОБЩИЙ С INLINE-СКРИПТОМ (src/lib/reloadBootstrap.ts).
// Раньше скрипт считал попытки ТОЛЬКО по параметру `_r` в адресе, а
// inline-скрипт при старте каждого документа вычищал `_r` из адреса
// (счётчик переезжал в sessionStorage). В результате этот путь видел всегда
// «попытку 0» и перезагружал документ без предела — то есть петля
// перезагрузок не была ограничена ничем. Теперь счётчик читается из всех
// носителей (адрес, sessionStorage, состояние окна) и пишется во все.

/** Скрипт перезагрузки документа, чьи чанки удалены деплоем. */
export const STALE_CHUNK_RELOAD_SCRIPT = `(function () {
  try {
    var MAX = 3;
    var KEY_N = "onitask:reload-n";
    var KEY_AT = "onitask:reload-at";
    var STATE = "__onitask_reload_state";
    var u = new URL(window.location.href);
    var raw = u.searchParams.get("_r") || "";
    var parts = raw.split(".");
    var n = parts.length > 1 ? parseInt(parts[1], 10) : 0;
    if (isNaN(n)) n = 0;
    // Общий бюджет: счётчик мог уехать из адреса в хранилище или в состояние
    // окна (inline-скрипт чистит служебные параметры при старте документа).
    try {
      var s = window.sessionStorage;
      if (s) {
        var stored = parseInt(s.getItem(KEY_N) || "0", 10);
        if (!isNaN(stored) && stored > n) n = stored;
      }
    } catch (e) {}
    // ОДНА перезагрузка на документ. Устаревший документ запрашивает СРАЗУ
    // много чанков, и на каждый пропавший сервер отдаёт этот скрипт: без
    // проверки ниже каждый экземпляр делал свою перезагрузку и увеличивал
    // счётчик. ФАКТ (воспроизведено локально): три «_r=<ts>.1/.2/.3» подряд за
    // 0,3 с — весь бюджет в 3 попытки сгорал в одном документе, и следующий
    // документ уже не мог перезагрузиться (быстрое моргание, затем чёрный экран).
    // Флаг живёт в том же состоянии окна, что и у inline-скрипта HTML.
    var st = null;
    try {
      st = window[STATE];
      if (!st || typeof st !== "object") {
        st = { initiated: false, serverBuild: null, attempts: 0 };
        window[STATE] = st;
      }
    } catch (e) { st = null; }
    if (st && st.initiated) return;
    try {
      if (st && typeof st.attempts === "number" && st.attempts > n) n = st.attempts;
    } catch (e) {}
    if (n >= MAX) return;
    // Отчёт на сервер: этот путь был единственным «немым» — по логам не было
    // видно, что документ перезагрузился из-за удалённого чанка.
    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        var payload = JSON.stringify({ reason: "stale-chunk", at: Date.now(), attempt: n + 1 });
        navigator.sendBeacon("/api/debug/boot", new Blob([payload], { type: "application/json" }));
      }
    } catch (e) {}
    var now = Date.now();
    u.searchParams.set("_r", String(now) + "." + String(n + 1));
    // Попытку считаем и в остальных носителях — иначе следующий документ
    // снова увидит «попытку 0» и петля не будет ограничена.
    try {
      var s2 = window.sessionStorage;
      if (s2) {
        s2.setItem(KEY_N, String(n + 1));
        s2.setItem(KEY_AT, String(now));
      }
    } catch (e) {}
    try {
      var st2 = window[STATE];
      if (st2 && typeof st2 === "object") {
        st2.attempts = n + 1;
        st2.initiated = true;
      }
    } catch (e) {}
    window.location.replace(u.toString());
  } catch (e) {
    try { window.location.reload(); } catch (e2) {}
  }
})();`;
