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
// Бюджет: не больше 3 перезагрузок (счётчик попыток в параметре `_r`) —
// иначе невосстановимый документ замкнул бы петлю.

/** Скрипт перезагрузки документа, чьи чанки удалены деплоем. */
export const STALE_CHUNK_RELOAD_SCRIPT = `(function () {
  try {
    var u = new URL(window.location.href);
    var raw = u.searchParams.get("_r") || "";
    var parts = raw.split(".");
    var n = parts.length > 1 ? parseInt(parts[1], 10) : 0;
    if (isNaN(n)) n = 0;
    if (n >= 3) return;
    // Отчёт на сервер: этот путь был единственным «немым» — по логам не было
    // видно, что документ перезагрузился из-за удалённого чанка.
    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        var payload = JSON.stringify({ reason: "stale-chunk", at: Date.now(), attempt: n + 1 });
        navigator.sendBeacon("/api/debug/boot", new Blob([payload], { type: "application/json" }));
      }
    } catch (e) {}
    u.searchParams.set("_r", String(Date.now()) + "." + String(n + 1));
    window.location.replace(u.toString());
  } catch (e) {
    try { window.location.reload(); } catch (e2) {}
  }
})();`;
