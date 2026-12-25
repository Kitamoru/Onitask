// Правила перезагрузки и восстановления после деплоя.
//
// Тесты ВЫПОЛНЯЮТ код (чистые функции из src/lib/reloadPolicy.ts, реальные
// requestReload/hardReload из src/lib/hardReload.ts и inline-скрипт из
// src/lib/reloadBootstrap.ts, запущенный в песочнице), а не ищут текст в
// исходнике (AGENTS.md §5).
//
// Что здесь закрывается: после деплоя Vercel удаляет чанки прежнего бандла,
// и открытая вкладка падает («Failed to fetch dynamically imported module» →
// чёрный экран). Логика перезагрузки, жившая в компоненте приложения, сама
// лежала в удалённом чанке — перезагрузиться было нечем. Теперь восстановление
// живёт в inline-скрипте внутри HTML и срабатывает до загрузки чанков.
//
// Отдельно проверяется регрессия, найденная ревью 2026-12-19: при
// недоступном sessionStorage бюджет петли исчезал целиком, и страница
// перезагружалась бесконечно. Теперь счётчик попыток едет ещё и в URL,
// поэтому ограничение работает вообще без хранилища.
import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  BUILD_PARAM,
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
  buildFreshUrl,
  decideAppReady,
  decideReload,
  formatFreshCounter,
  isAppMounted,
  isAppReady,
  markAppMounted,
  markAppReady,
  mergeCounters,
  parseFreshCounter,
  readStoredCounter,
  restoreReloadBudget,
  shouldRestoreBudget,
  stripReloadParams,
  writeStoredCounter,
} from '@/lib/reloadPolicy';
import { buildReloadBootstrapScript } from '@/lib/reloadBootstrap';

const EMBEDDED = 'aaa111';

describe('счётчик попыток: URL + хранилище', () => {
  it('разбирает значение параметра-«антикэша»', () => {
    expect(parseFreshCounter('1755612345678.2')).toEqual({
      at: 1755612345678,
      attempts: 2,
    });
  });

  it('формат прежней версии (без номера попытки) считается одной попыткой', () => {
    expect(parseFreshCounter('1755612345678')).toEqual({
      at: 1755612345678,
      attempts: 1,
    });
  });

  it('мусор в параметре не ломает разбор', () => {
    expect(parseFreshCounter('не-число')).toBeNull();
    expect(parseFreshCounter(null)).toBeNull();
    expect(parseFreshCounter(undefined)).toBeNull();
  });

  it('собирает значение параметра обратно', () => {
    expect(formatFreshCounter(123, 2)).toBe('123.2');
  });

  it('объединение берёт максимум (иначе счётчик занижается и петля возвращается)', () => {
    expect(mergeCounters({ attempts: 3, lastAt: 10 }, { attempts: 1, lastAt: 99 })).toEqual({
      attempts: 3,
      lastAt: 99,
    });
  });

  it('недоступное хранилище даёт нулевой счётчик и не бросает', () => {
    const broken = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
    };

    expect(readStoredCounter(broken)).toEqual({ attempts: 0, lastAt: 0 });
    expect(writeStoredCounter(broken, { attempts: 1, lastAt: 2 })).toBe(false);
  });
});

describe('decideReload — единое решение «перезагружать ли»', () => {
  const counter = { attempts: 0, lastAt: 0 };

  it('свежая сессия — перезагружать можно', () => {
    expect(decideReload({ counter })).toEqual({ allow: true, reason: 'ok', attempts: 0 });
  });

  it('в этом документе уже перезагружались — второй раз нельзя', () => {
    expect(decideReload({ counter, initiatedInDocument: true }).reason).toBe('already-initiated');
  });

  it('бюджет исчерпан — показываем экран ошибки', () => {
    const decision = decideReload({ counter: { attempts: RELOAD_MAX_ATTEMPTS, lastAt: 0 } });

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe('max-attempts');
  });

  it('последняя доступная попытка — ещё разрешена', () => {
    expect(
      decideReload({ counter: { attempts: RELOAD_MAX_ATTEMPTS - 1, lastAt: 0 } }).allow,
    ).toBe(true);
  });

  it('гард по сборке: уже перезагружались ради этой сборки, а клиент не на ней', () => {
    const decision = decideReload({
      counter,
      reloadedForBuild: 'bbb222',
      serverBuild: 'bbb222',
      embeddedBuild: 'aaa111',
    });

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe('same-build');
  });

  it('гард не мешает, когда клиент уже на нужной сборке (восстановление состоялось)', () => {
    expect(
      decideReload({
        counter,
        reloadedForBuild: 'bbb222',
        serverBuild: 'bbb222',
        embeddedBuild: 'bbb222',
      }).allow,
    ).toBe(true);
  });

  it('новая серверная сборка — гард от прошлой не мешает', () => {
    expect(
      decideReload({
        counter,
        reloadedForBuild: 'bbb222',
        serverBuild: 'ccc333',
        embeddedBuild: 'aaa111',
      }).allow,
    ).toBe(true);
  });
});

describe('buildFreshUrl — обход кэша документа', () => {
  it('кладёт метку времени и номер попытки', () => {
    const url = new URL(buildFreshUrl('https://onitask.vercel.app/flowboard', 1755612345678, 2));

    expect(url.searchParams.get(FRESH_PARAM)).toBe('1755612345678.2');
  });

  it('перезаписывает прежний параметр — второй вызов даёт новый ключ кэша', () => {
    const first = buildFreshUrl('https://onitask.vercel.app/', 1000, 1);
    const second = buildFreshUrl(first, 2000, 2);

    expect(second).not.toBe(first);
    expect(new URL(second).searchParams.get(FRESH_PARAM)).toBe('2000.2');
  });

  it('носит гард по сборке и убирает его, когда сборки нет', () => {
    const withBuild = new URL(buildFreshUrl('https://onitask.vercel.app/', 1000, 1, 'bbb222'));
    const without = new URL(buildFreshUrl('https://onitask.vercel.app/?_rb=bbb222', 1000, 1, null));

    expect(withBuild.searchParams.get(BUILD_PARAM)).toBe('bbb222');
    expect(without.searchParams.has(BUILD_PARAM)).toBe(false);
  });

  it('не теряет остальные параметры и якорь', () => {
    const url = new URL(
      buildFreshUrl('https://onitask.vercel.app/flowboard?view=stream#top', 1000, 1),
    );

    expect(url.pathname).toBe('/flowboard');
    expect(url.searchParams.get('view')).toBe('stream');
    expect(url.hash).toBe('#top');
  });

  it('чистка служебных параметров не трогает остальные', () => {
    const url = new URL(stripReloadParams('https://onitask.vercel.app/?view=stream&_r=1.1&_rb=abc'));

    expect(url.searchParams.get('view')).toBe('stream');
    expect(url.searchParams.has(FRESH_PARAM)).toBe(false);
    expect(url.searchParams.has(BUILD_PARAM)).toBe(false);
  });
});

interface SandboxOptions {
  buildSha?: string;
  serverBuild?: string | null;
  storage?: Record<string, string>;
  storageBroken?: boolean;
  href?: string;
  navigateFails?: boolean;
  /** location.reload() работает, даже когда переход по URL невозможен. */
  reloadAllowed?: boolean;
  initiated?: boolean;
  knownServerBuild?: string | null;
  /** Тип навигации, который отдаёт Navigation Timing в песочнице. */
  navType?: string;
  redirectCount?: number;
}

interface Sandbox {
  store: Map<string, string>;
  calls: { replaced: string[]; assigned: string[]; reloaded: number };
  loadDocument(): void;
  /** Повторный запуск скрипта в том же документе (без сброса флагов). */
  rerunScript(): void;
  fire(type: string, event: unknown): void;
  fireResetTimer(): void;
  /** Сторож: приложение так и не отметило готовность. */
  fireWatchdog(): void;
  /** Отметить, что приложение отрисовалось. */
  markReady(): void;
  /** Отметить, что приложение смонтировалось (данные могут ещё идти). */
  markMounted(): void;
  /** Запросы, которые скрипт ушёл на сервер. */
  fetches(): { url: string; method: string }[];
  /** Отчёты, отправленные на /api/debug/boot (тело запроса разобрано). */
  reports(): Record<string, unknown>[];
  fireBuildCheck(): void;
  href(): string;
  navigations(): number;
  listenerCount(type: string): number;
  setHref(value: string): void;
  setServerBuild(value: string | null): void;
  /** Состояние видимости документа (для отчёта об уходе). */
  setVisibility(value: string): void;
}

/**
 * Песочница для inline-скрипта: подменяет window/document/fetch и выполняет
 * скрипт как есть. loadDocument() имитирует следующий документ: адрес и
 * хранилище переживают перезагрузку, состояние окна — нет.
 */
function createSandbox(opts: SandboxOptions = {}): Sandbox {
  const store = new Map(Object.entries(opts.storage ?? {}));
  const calls = { replaced: [] as string[], assigned: [] as string[], reloaded: 0 };
  let currentHref = opts.href ?? 'https://onitask.vercel.app/flowboard';
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const timeouts: { cb: () => void; ms: number }[] = [];
  const intervals: (() => void)[] = [];

  const location: Record<string, unknown> = {
    replace: (url: string) => {
      if (opts.navigateFails) throw new Error('blocked');
      calls.replaced.push(url);
      currentHref = url;
    },
    assign: (url: string) => {
      if (opts.navigateFails) throw new Error('blocked');
      calls.assigned.push(url);
      currentHref = url;
    },
    reload: () => {
      if (opts.navigateFails && !opts.reloadAllowed) throw new Error('blocked');
      calls.reloaded += 1;
    },
  };
  Object.defineProperty(location, 'href', {
    get: () => currentHref,
    set: (value: string) => {
      if (opts.navigateFails) throw new Error('blocked');
      calls.assigned.push(value);
      currentHref = value;
    },
  });

  const win: Record<string, unknown> = {
    sessionStorage: {
      getItem: (k: string) => {
        if (opts.storageBroken) throw new Error('denied');
        return store.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        if (opts.storageBroken) throw new Error('denied');
        store.set(k, v);
      },
    },
    location,
    history: {
      replaceState: (_a: unknown, _b: unknown, url: string) => {
        currentHref = url;
      },
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (listeners[type] ??= []).push(fn);
    },
  };

  const doc = {
    visibilityState: 'visible',
    // Слушатели документа пишутся в общий список: песочница должна уметь
    // отыграть уход вкладки (visibilitychange -> hidden), иначе отчёт об
    // уходе нечем проверить.
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (listeners[type] ??= []).push(fn);
    },
  };

  let serverBuild = opts.serverBuild ?? null;
  const fetchCalls: { url: string; method: string; body?: string }[] = [];
  const fetchMock = async (url: string, opts?: { method?: string; body?: string }) => {
    fetchCalls.push({ url: String(url), method: opts?.method ?? 'GET', body: opts?.body });
    return {
      ok: true,
      json: async () => ({ build: serverBuild }),
    };
  };

  // Navigation Timing: песочница отдаёт тип навигации, который задали в опциях.
  const perfStub = {
    getEntriesByType: (type: string) =>
      type === 'navigation'
        ? [{ type: opts.navType ?? 'navigate', redirectCount: opts.redirectCount ?? 0 }]
        : [],
  };

  function runScript(): void {
    const script = buildReloadBootstrapScript(opts.buildSha ?? EMBEDDED);
    // eslint-disable-next-line no-new-func
    const fn = new Function(
      'window', 'document', 'fetch', 'setInterval', 'setTimeout', 'URL', 'performance',
      script,
    );
    fn(
      win,
      doc,
      fetchMock,
      (cb: () => void) => intervals.push(cb),
      (cb: () => void, ms?: number) => timeouts.push({ cb, ms: typeof ms === 'number' ? ms : 0 }),
      URL,
      perfStub,
    );
  }

  function loadDocument(): void {
    // Новый документ: состояние окна и флаг запуска скрипта обнуляются,
    // старые слушатели и таймеры вместе с документом исчезают.
    delete win[RELOAD_BOOT_FLAG];
    win[RELOAD_STATE_KEY] = {
      initiated: opts.initiated ?? false,
      serverBuild: opts.knownServerBuild ?? null,
    };
    for (const key of Object.keys(listeners)) listeners[key] = [];
    timeouts.length = 0;
    intervals.length = 0;
    runScript();
  }

  function fire(type: string, event: unknown): void {
    for (const listener of listeners[type] ?? []) listener(event);
  }

  return {
    store,
    calls,
    loadDocument,
    rerunScript: runScript,
    fire,
    fireResetTimer: () => {
      for (const t of timeouts) if (t.ms === RELOAD_RESET_AFTER_MS) t.cb();
    },
    fireWatchdog: () => {
      for (const t of timeouts) if (t.ms === RELOAD_WATCHDOG_MS) t.cb();
    },
    markReady: () => {
      win[RELOAD_READY_FLAG] = true;
    },
    markMounted: () => {
      win[RELOAD_APP_MOUNTED_FLAG] = true;
    },
    fetches: () => fetchCalls,
    reports: () =>
      fetchCalls
        .filter((c) => c.url === '/api/debug/boot' && typeof c.body === 'string')
        .map((c) => JSON.parse(c.body as string) as Record<string, unknown>),
    fireBuildCheck: () => {
      for (const cb of intervals) cb();
    },
    href: () => currentHref,
    navigations: () => calls.replaced.length + calls.assigned.length + calls.reloaded,
    listenerCount: (type: string) => (listeners[type] ?? []).length,
    setHref: (value: string) => {
      currentHref = value;
    },
    setServerBuild: (value: string | null) => {
      serverBuild = value;
    },
    setVisibility: (value: string) => {
      doc.visibilityState = value;
    },
  };
}

/** Ошибка загрузки чанка в терминах DOM-события. */
function chunkScriptError() {
  return { target: { src: 'https://onitask.vercel.app/_next/static/chunks/app/page-123.js' } };
}

describe('inline-скрипт восстановления (реально исполняется)', () => {
  it('при разошедшейся сборке перезагружает страницу с обходом кэша', async () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222' });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.calls.replaced.length).toBe(1);
    const url = new URL(sandbox.calls.replaced[0]);
    expect(url.pathname).toBe('/flowboard');
    expect(url.searchParams.get(FRESH_PARAM)).toContain('.');
    expect(url.searchParams.get(BUILD_PARAM)).toBe('bbb222');
  });

  it('при совпавшей сборке не перезагружает', async () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.navigations()).toBe(0);
  });

  it('ошибка загрузки чанка при разошедшейся сборке вызывает перезагрузку', () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', knownServerBuild: 'bbb222' });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    expect(sandbox.calls.replaced.length).toBe(1);
    expect(new URL(sandbox.calls.replaced[0]).searchParams.get(FRESH_PARAM)).toBeTruthy();
    expect(new URL(sandbox.calls.replaced[0]).searchParams.get(BUILD_PARAM)).toBe('bbb222');
  });

  it('ошибка загрузки чанка (unhandledrejection) при разошедшейся сборке вызывает перезагрузку', () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', knownServerBuild: 'bbb222' });
    sandbox.loadDocument();

    sandbox.fire('unhandledrejection', {
      reason: { name: 'TypeError', message: 'Failed to fetch dynamically imported module' },
    });

    expect(sandbox.calls.replaced.length).toBe(1);
  });

  it('ошибка загрузки чанка при совпавшей сборке НЕ перезагружает документ', () => {
    // Сетевой сбой на чанке при той же сборке — не деплой. Раньше он
    // запускал перезагрузку и выжигал бюджет; теперь только отчёт/экран.
    const sandbox = createSandbox({ serverBuild: EMBEDDED, knownServerBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    expect(sandbox.navigations()).toBe(0);
    expect(sandbox.reports().some((r) => r.reason === 'chunk-no-reload')).toBe(true);
  });

  it('ошибка чанка до ответа /api/build: сборка совпала — перезагрузки нет', async () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.navigations()).toBe(0);
    expect(sandbox.reports().some((r) => r.reason === 'chunk-no-reload')).toBe(true);
  });

  it('ошибка НЕ про чанк (404 картинки) перезагрузку не вызывает', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.fire('error', {
      target: { src: 'https://onitask.vercel.app/_next/static/media/avatar.woff2' },
    });

    expect(sandbox.navigations()).toBe(0);
  });

  it('серия ошибок чанка в одном документе даёт ОДНУ перезагрузку', () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', knownServerBuild: 'bbb222' });
    sandbox.loadDocument();

    for (let i = 0; i < RELOAD_MAX_ATTEMPTS + 5; i += 1) {
      sandbox.fire('error', chunkScriptError());
    }

    expect(sandbox.calls.replaced.length).toBe(1);
  });

  it('исчерпанный лимит попыток — перезагрузки больше нет', () => {
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    expect(sandbox.navigations()).toBe(0);
  });

  it('РЕГРЕССИЯ P0-1: без sessionStorage бюджет всё равно ограничивает петлю', () => {
    // sessionStorage недоступен (приватный режим / ограничения WebView).
    // Счётчик попыток в этом случае живёт только в URL — и он обязан
    // ограничивать число перезагрузок, иначе страница грузится вечно.
    const sandbox = createSandbox({ serverBuild: EMBEDDED, storageBroken: true });

    for (let doc = 0; doc < RELOAD_MAX_ATTEMPTS; doc += 1) {
      sandbox.loadDocument();
      // Сторож не ставит гард по сборке — проверяем именно бюджет попыток.
      sandbox.fireWatchdog();
    }
    const navigationsDuringBudget = sandbox.navigations();

    // Следующий документ: бюджет исчерпан — перезагрузки нет.
    sandbox.loadDocument();
    sandbox.fireWatchdog();

    expect(navigationsDuringBudget).toBe(RELOAD_MAX_ATTEMPTS);
    expect(sandbox.navigations()).toBe(RELOAD_MAX_ATTEMPTS);
  });

  it('без хранилища счётчик остаётся в URL (иначе бюджет пропал бы)', () => {
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      knownServerBuild: 'bbb222',
      storageBroken: true,
    });
    sandbox.loadDocument();
    sandbox.fire('error', chunkScriptError());

    expect(new URL(sandbox.href()).searchParams.get(FRESH_PARAM)).toContain('.');
  });

  it('с доступным хранилищем служебные параметры убираются из адреса', () => {
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      href: 'https://onitask.vercel.app/flowboard?_r=1000.1&_rb=bbb222',
    });
    sandbox.loadDocument();

    expect(new URL(sandbox.href()).searchParams.has(FRESH_PARAM)).toBe(false);
    expect(new URL(sandbox.href()).searchParams.has(BUILD_PARAM)).toBe(false);
    expect(sandbox.store.get(RELOAD_COUNT_KEY)).toBe('1');
  });

  it('гард по сборке: вторая перезагрузка под ту же серверную сборку НЕ делается', async () => {
    // Первый документ: сборка разошлась → перезагрузка под новую сборку.
    const sandbox = createSandbox({ serverBuild: 'bbb222' });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));
    expect(sandbox.calls.replaced.length).toBe(1);

    // Второй документ: HTML всё ещё старый (его отдаёт кэш), серверная сборка
    // та же → повторная перезагрузка ничего не изменит.
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.calls.replaced.length).toBe(1);
  });

  it('гард по сборке блокирует и ветку «ошибка чанка» (P1-2 закрыт)', () => {
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      knownServerBuild: 'bbb222',
      storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
    });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    expect(sandbox.navigations()).toBe(0);
  });

  it('исчерпанный бюджет: сборка НЕ помечается, иначе восстановление заблокировано навсегда', async () => {
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.navigations()).toBe(0);
    expect(sandbox.store.get(RELOAD_FOR_BUILD_KEY)).toBeUndefined();
  });

  it('неудавшийся переход не помечает сборку (P1-3)', async () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', navigateFails: true });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.navigations()).toBe(0);
    expect(sandbox.store.get(RELOAD_FOR_BUILD_KEY)).toBeUndefined();
    // Счётчик не вырос: неудачная попытка не должна съедать бюджет.
    expect(sandbox.store.get(RELOAD_COUNT_KEY)).toBe('0');
  });

  it('счётчик попыток общий с React-механизмом (те же ключи sessionStorage)', async () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222' });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.store.get(RELOAD_AT_KEY)).toBeTruthy();
    expect(sandbox.store.get(RELOAD_COUNT_KEY)).toBe('1');
  });

  it('после тихой жизни ЗДОРОВОГО документа бюджет восстанавливается (следующий деплой сможет перезагрузиться)', () => {
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });
    sandbox.loadDocument();
    sandbox.markReady();

    sandbox.fireResetTimer();

    expect(sandbox.store.get(RELOAD_COUNT_KEY)).toBe('0');
  });
});

/**
 * React-путь: реальный requestReload/hardReload из src/lib/hardReload.ts
 * в подменённом окне.
 */
interface ReactEnv {
  calls: { replaced: string[]; assigned: string[]; reloaded: number };
  store: Map<string, string>;
  href(): string;
  navigations(): number;
  /** Имитация следующего документа: состояние окна обнуляется, адрес — нет. */
  newDocument(): void;
  /** Имитация SPA-перехода: адрес меняется, состояние окна — нет. */
  setHref(value: string): void;
}

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

function createReactEnv(opts: SandboxOptions = {}): ReactEnv {
  const store = new Map(Object.entries(opts.storage ?? {}));
  const calls = { replaced: [] as string[], assigned: [] as string[], reloaded: 0 };
  let currentHref = opts.href ?? 'https://onitask.vercel.app/boards';

  const location: Record<string, unknown> = {
    replace: (url: string) => {
      if (opts.navigateFails) throw new Error('blocked');
      calls.replaced.push(url);
      currentHref = url;
    },
    assign: (url: string) => {
      if (opts.navigateFails) throw new Error('blocked');
      calls.assigned.push(url);
      currentHref = url;
    },
    reload: () => {
      if (opts.navigateFails && !opts.reloadAllowed) throw new Error('blocked');
      calls.reloaded += 1;
    },
  };
  Object.defineProperty(location, 'href', {
    get: () => currentHref,
    set: (value: string) => {
      if (opts.navigateFails) throw new Error('blocked');
      calls.assigned.push(value);
      currentHref = value;
    },
  });

  const win: Record<string, unknown> = {
    sessionStorage: {
      getItem: (k: string) => {
        if (opts.storageBroken) throw new Error('denied');
        return store.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        if (opts.storageBroken) throw new Error('denied');
        store.set(k, v);
      },
    },
    location,
    history: {
      replaceState: (_a: unknown, _b: unknown, url: string) => {
        currentHref = url;
      },
    },
  };
  if (opts.initiated || opts.knownServerBuild) {
    win[RELOAD_STATE_KEY] = {
      initiated: opts.initiated ?? false,
      serverBuild: opts.knownServerBuild ?? null,
    };
  }
  (globalThis as { window?: unknown }).window = win;

  return {
    calls,
    store,
    href: () => currentHref,
    navigations: () => calls.replaced.length + calls.assigned.length + calls.reloaded,
    newDocument: () => {
      win[RELOAD_STATE_KEY] = {
        initiated: false,
        serverBuild: opts.knownServerBuild ?? null,
        attempts: 0,
      };
    },
    setHref: (value: string) => {
      currentHref = value;
    },
  };
}

/** Загрузить hardReload с нужной вшитой сборкой (BUILD_SHA читается при импорте). */
async function loadHardReload(buildSha: string) {
  process.env.NEXT_PUBLIC_BUILD_SHA = buildSha;
  vi.resetModules();
  return import('@/lib/hardReload');
}

describe('requestReload — общий бюджет с inline-скриптом', () => {
  it('перезагружает и помечает попытку', async () => {
    const env = createReactEnv();
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(true);
    expect(env.navigations()).toBe(1);
    expect(env.store.get(RELOAD_COUNT_KEY)).toBe('1');
    expect(new URL(env.href()).searchParams.get(FRESH_PARAM)).toBe('1000.1');
  });

  it('после исчерпания лимита — отказ (показываем экран ошибки)', async () => {
    const env = createReactEnv({ storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) } });
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(false);
    expect(env.navigations()).toBe(0);
  });

  it('второй вызов в том же документе — отказ (серия перезагрузок подряд)', async () => {
    const env = createReactEnv();
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(true);
    expect(requestReload(2000)).toBe(false);
    expect(env.navigations()).toBe(1);
  });

  it('решение React-пути и inline-скрипта — одно и то же (общее состояние окна)', async () => {
    const env = createReactEnv({ initiated: true });
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(false);
    expect(env.navigations()).toBe(0);
  });

  it('РЕГРЕССИЯ P0-1: без sessionStorage бюджет ограничивает петлю', async () => {
    const env = createReactEnv({ storageBroken: true });
    const { requestReload } = await loadHardReload(EMBEDDED);

    // Первая попытка: адрес получает счётчик.
    expect(requestReload(1000)).toBe(true);
    const first = new URL(env.href());
    expect(first.searchParams.get(FRESH_PARAM)).toBe('1000.1');

    // Второй документ: счётчик приехал в URL, значит бюджет помнится.
    env.newDocument();
    expect(requestReload(2000)).toBe(true);
    expect(new URL(env.href()).searchParams.get(FRESH_PARAM)).toBe('2000.2');

    // Третий документ — последняя разрешённая попытка.
    env.newDocument();
    expect(requestReload(3000)).toBe(true);
    expect(new URL(env.href()).searchParams.get(FRESH_PARAM)).toBe('3000.3');

    // Четвёртый — бюджет исчерпан.
    env.newDocument();
    expect(requestReload(4000)).toBe(false);
  });

  it('неудавшийся переход возвращает false (P1-3)', async () => {
    const env = createReactEnv({ navigateFails: true });
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(false);
    expect(env.navigations()).toBe(0);
    expect(env.store.get(RELOAD_FOR_BUILD_KEY)).toBeUndefined();
  });

  it('гард по сборке блокирует React-путь так же, как inline-скрипт', async () => {
    const env = createReactEnv({
      knownServerBuild: 'bbb222',
      storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
    });
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(false);
    expect(env.navigations()).toBe(0);
  });
});

describe('hardReload — ручная перезагрузка (кнопка «Перезагрузить»)', () => {
  it('работает даже при исчерпанном бюджете (пользователь решил сам)', async () => {
    const env = createReactEnv({ storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) } });
    const { hardReload } = await loadHardReload(EMBEDDED);

    expect(hardReload(1000)).toBe(true);
    expect(env.navigations()).toBe(1);
  });

  it('идёт по свежему адресу (обход кэша), а не обычным reload()', async () => {
    const env = createReactEnv();
    const { hardReload } = await loadHardReload(EMBEDDED);

    expect(hardReload(1000)).toBe(true);
    expect(env.calls.reloaded).toBe(0);
    expect(new URL(env.href()).searchParams.get(FRESH_PARAM)).toBe('1000.1');
  });
});

/**
 * Паритет: inline-скрипт (HTML) и React-путь обязаны решать одинаково,
 * иначе один из них обойдёт бюджет и вернёт серию перезагрузок.
 */
describe('паритет inline-скрипта и React-пути', () => {
  const scenarios: {
    name: string;
    opts: SandboxOptions;
    embedded: string;
  }[] = [
    {
      name: 'чистая сессия',
      opts: { serverBuild: 'bbb222', knownServerBuild: 'bbb222' },
      embedded: EMBEDDED,
    },
    {
      name: 'осталась одна попытка',
      opts: {
        serverBuild: 'bbb222',
        knownServerBuild: 'bbb222',
        storage: { [RELOAD_COUNT_KEY]: '2' },
      },
      embedded: EMBEDDED,
    },
    {
      name: 'бюджет исчерпан',
      opts: {
        serverBuild: 'bbb222',
        knownServerBuild: 'bbb222',
        storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
      },
      embedded: EMBEDDED,
    },
    {
      name: 'гард активен (клиент не на нужной сборке)',
      opts: {
        serverBuild: 'bbb222',
        knownServerBuild: 'bbb222',
        storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
      },
      embedded: EMBEDDED,
    },
    {
      name: 'гард уже неактивен (клиент на нужной сборке)',
      opts: {
        serverBuild: 'ccc333',
        knownServerBuild: 'ccc333',
        storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
      },
      embedded: 'bbb222',
    },
    {
      name: 'перезагрузка уже инициирована в документе',
      opts: { serverBuild: 'bbb222', knownServerBuild: 'bbb222', initiated: true },
      embedded: EMBEDDED,
    },
    {
      name: 'испорченный параметр _r в адресе',
      opts: {
        serverBuild: 'bbb222',
        knownServerBuild: 'bbb222',
        href: 'https://onitask.vercel.app/boards?_r=abc',
      },
      embedded: EMBEDDED,
    },
  ];

  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      // inline-скрипт
      const sandbox = createSandbox({ ...scenario.opts, buildSha: scenario.embedded });
      sandbox.loadDocument();
      sandbox.fire('error', chunkScriptError());
      const inlineNavigated = sandbox.navigations() > 0;
      const inlineUrl = new URL(sandbox.href());

      // React-путь на тех же входных данных
      const env = createReactEnv(scenario.opts);
      const { requestReload } = await loadHardReload(scenario.embedded);
      const reactNavigated = requestReload(1000);
      const reactUrl = new URL(env.href());

      expect(reactNavigated).toBe(inlineNavigated);
      // Номер попытки должен совпасть: метка времени у путей своя
      // (inline-скрипт берёт Date.now(), React-путь — переданное время).
      const inlineAttempts = inlineUrl.searchParams.get(FRESH_PARAM)?.split('.')[1] ?? null;
      const reactAttempts = reactUrl.searchParams.get(FRESH_PARAM)?.split('.')[1] ?? null;
      expect(reactAttempts).toBe(inlineAttempts);
      expect(reactUrl.searchParams.get(BUILD_PARAM)).toBe(
        inlineUrl.searchParams.get(BUILD_PARAM),
      );
    });
  }
});

describe('доработки по ревью v2 (D-1, D-5, D-7, D-8)', () => {
  it('D-1: автоматика НЕ использует location.reload() — счётчик не уехал бы в URL', () => {
    // location.replace и location.assign бросают, location.reload работает.
    // reload() не меняет адрес ⇒ счётчик попыток в следующий документ не
    // поедет ⇒ без хранилища бюджет потерялся бы и вышла бы петля.
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      knownServerBuild: 'bbb222',
      navigateFails: true,
      reloadAllowed: true,
    });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    expect(sandbox.calls.reloaded).toBe(0);
    expect(sandbox.navigations()).toBe(0);
    expect(sandbox.store.get(RELOAD_COUNT_KEY)).toBe('0');
  });

  it('D-1: React-путь — тоже не перезагружает автоматически (тот же запрет)', async () => {
    const env = createReactEnv({ navigateFails: true, reloadAllowed: true });
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(1000)).toBe(false);
    expect(env.calls.reloaded).toBe(0);
  });

  it('D-1: ручная кнопка перезагружает даже когда переход по URL невозможен', async () => {
    const env = createReactEnv({ navigateFails: true, reloadAllowed: true });
    const { hardReload } = await loadHardReload(EMBEDDED);

    expect(hardReload(1000)).toBe(true);
    expect(env.calls.reloaded).toBe(1);
  });

  it('D-5: второй запуск скрипта в том же документе ничего не добавляет', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();
    sandbox.rerunScript();

    expect(sandbox.listenerCount('error')).toBe(1);
    expect(sandbox.listenerCount('unhandledrejection')).toBe(1);
  });

  it('D-7: периодическая проверка сборки ловит новый деплой', async () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));
    expect(sandbox.navigations()).toBe(0);

    sandbox.setServerBuild('bbb222');
    sandbox.fireBuildCheck();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.navigations()).toBe(1);
    expect(new URL(sandbox.href()).searchParams.get(BUILD_PARAM)).toBe('bbb222');
  });

  it('D-7: при активном гарде периодическая проверка не перезагружает', async () => {
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      knownServerBuild: 'bbb222',
      storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
    });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    sandbox.fireBuildCheck();
    await new Promise((r) => setTimeout(r, 0));

    expect(sandbox.navigations()).toBe(0);
  });

  it('D-8: SPA-переход без хранилища не обнуляет бюджет', () => {
    // Документ загрузился со счётчиком в адресе (инцидент уже идёт), но
    // sessionStorage недоступен. Внутренняя ссылка меняет адрес и уводит _r
    // из адресной строки — без хранилища счётчик тогда обнулился бы, и лимит
    // «3 попытки» перестал бы быть пределом. Состояние окна его переживает.
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      knownServerBuild: 'bbb222',
      storageBroken: true,
      href: 'https://onitask.vercel.app/boards?_r=1000.1',
    });
    sandbox.loadDocument();

    sandbox.setHref('https://onitask.vercel.app/boards');
    sandbox.fire('error', chunkScriptError());

    expect(sandbox.navigations()).toBe(1);
    expect(new URL(sandbox.href()).searchParams.get(FRESH_PARAM)).toContain('.2');
  });

  it('D-8: то же для React-пути', async () => {
    const env = createReactEnv({
      storageBroken: true,
      href: 'https://onitask.vercel.app/boards?_r=1000.1',
    });
    const { requestReload } = await loadHardReload(EMBEDDED);
    // Счётчик из адреса успел запомнить inline-скрипт при загрузке документа.
    (globalThis as unknown as { window?: Record<string, unknown> }).window![RELOAD_STATE_KEY] = {
      initiated: false,
      serverBuild: null,
      attempts: 1,
    };
    // SPA-переход уводит _r из адресной строки.
    env.setHref('https://onitask.vercel.app/boards');

    expect(requestReload(2000)).toBe(true);

    expect(new URL(env.href()).searchParams.get(FRESH_PARAM)).toBe('2000.2');
  });

  it('D-8: React-путь запоминает прочитанный счётчик в состоянии окна', async () => {
    // Носитель бюджета — состояние окна: переживает SPA-переход, который
    // уводит _r из адресной строки. Счётчик запоминается даже тогда, когда
    // перезагрузка запрещена: иначе после SPA-перехода бюджет обнулился бы.
    const env = createReactEnv({
      storageBroken: true,
      href: 'https://onitask.vercel.app/boards?_r=1000.3',
    });
    const { requestReload } = await loadHardReload(EMBEDDED);

    expect(requestReload(4000)).toBe(false);

    const state = (globalThis as unknown as { window: Record<string, unknown> }).window[
      RELOAD_STATE_KEY
    ] as { attempts: number };
    expect(state.attempts).toBe(3);
  });
});


/**
 * Сторож: документ, в котором приложение так и не отрисовалось.
 *
 * Чёрный экран — это не «ошибка чанка», а документ, который не нарисовал
 * интерфейс: протухший чанк, упавшее дерево React, зависшая авторизация.
 * Логика восстановления внутри такого документа может быть как раз в
 * удалённом чанке — то есть перезагрузиться было нечем. Сторож в inline-
 * скрипте (он переживает деплой) — единственный, кто может заметить
 * отсутствие отрисовки и перезагрузить документ.
 */
describe('сторож: документ не отрисовался', () => {
  it('неготовый документ перезагружается (обход кэша, счётчик попытки в адресе)', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.fireWatchdog();

    expect(sandbox.calls.replaced.length).toBe(1);
    expect(new URL(sandbox.calls.replaced[0]).searchParams.get(FRESH_PARAM)).toContain('.');
  });

  it('готовый документ сторожа не трогает', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();
    sandbox.markReady();

    sandbox.fireWatchdog();

    expect(sandbox.navigations()).toBe(0);
  });

  it('смонтированный документ (данные ещё идут) сторожа не трогает', () => {
    // Живой пользователь с медленной сетью: худшее время загрузки 61,5 с.
    // Перезагрузка ему не поможет - сервер отдаст то же самое, а он увидит
    // ещё один лоадер. Значит сторож смотрит на «приложение смонтировалось»,
    // а не на «данные пришли».
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();
    sandbox.markMounted();

    sandbox.fireWatchdog();

    expect(sandbox.navigations()).toBe(0);
  });

  it('бюджет попыток ограничивает и сторожа (иначе — бесконечная петля)', () => {
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });
    sandbox.loadDocument();

    sandbox.fireWatchdog();

    expect(sandbox.navigations()).toBe(0);
  });

  it('НЕготовый документ не восстанавливает бюджет (иначе сторож зациклится)', () => {
    // Каждый новый документ «тихо ждёт» 15 с и обнулял бы счётчик — сторож
    // перезагружал бы страницу бесконечно. Бюджет восстанавливается только
    // в документе, который отметил готовность.
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });
    sandbox.loadDocument();

    sandbox.fireResetTimer();

    expect(sandbox.store.get(RELOAD_COUNT_KEY)).toBe(String(RELOAD_MAX_ATTEMPTS));
  });
});

/**
 * Гард по сборке: срок жизни и снятие.
 *
 * Гард отвечает на вопрос «повторная перезагрузка под ту же серверную сборку
 * имеет смысл?». Раньше он жил бесконечно: после успешного восстановления
 * (клиент на серверной сборке) гард оставался в хранилище и блокировал
 * восстановление при СЛЕДУЮЩЕМ инциденте — клиент снова отстал, а гард всё
 * ещё говорил «уже пробовали». Документ оставался чёрным навсегда.
 */
describe('гард по сборке: срок жизни и снятие', () => {
  it('гард снимается, когда клиент на серверной сборке (восстановление состоялось)', async () => {
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
    });
    sandbox.loadDocument();
    await new Promise((res) => setTimeout(res, 0));

    expect(sandbox.store.get(RELOAD_FOR_BUILD_KEY)).toBe('');
  });

  it('живой гард (попытка была недавно) запрещает повтор под ту же сборку', async () => {
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      storage: {
        [RELOAD_FOR_BUILD_KEY]: 'bbb222',
        [RELOAD_AT_KEY]: String(Date.now()),
      },
    });
    sandbox.loadDocument();
    await new Promise((res) => setTimeout(res, 0));

    expect(sandbox.navigations()).toBe(0);
  });

  it('гард истекает и без хранилища (иначе он блокировал бы восстановление навсегда)', () => {
    // sessionStorage недоступен — время последней попытки приезжает только в
    // URL («_r»). Гард обязан истечь по нему, а не жить вечно.
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      knownServerBuild: 'bbb222',
      storageBroken: true,
      href: 'https://onitask.vercel.app/flowboard?_r=' + (Date.now() - RELOAD_GUARD_TTL_MS - 1000) + '.1&_rb=bbb222',
    });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    expect(sandbox.navigations()).toBe(1);
  });

  it('истёкший гард (попытка была давно) больше не блокирует восстановление', async () => {
    const sandbox = createSandbox({
      serverBuild: 'bbb222',
      storage: {
        [RELOAD_FOR_BUILD_KEY]: 'bbb222',
        [RELOAD_AT_KEY]: String(Date.now() - RELOAD_GUARD_TTL_MS - 1000),
      },
    });
    sandbox.loadDocument();
    await new Promise((res) => setTimeout(res, 0));

    expect(sandbox.navigations()).toBe(1);
    expect(new URL(sandbox.href()).searchParams.get(BUILD_PARAM)).toBe('bbb222');
  });
});

/**
 * Отчёт клиента на сервер.
 *
 * Внутри Telegram WebView нет консоли, а логи Vercel видят только серверные
 * запросы — без отчёта мы не знаем, какая сборка у клиента, отрисовалось ли
 * приложение и что сломалось. Отчёт присылает inline-скрипт: он работает
 * даже тогда, когда приложение не запустилось.
 */
describe('отчёт клиента на сервер', () => {
  it('при загрузке документа скрипт шлёт отчёт', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    const reports = sandbox.fetches().filter((f) => f.url === '/api/debug/boot');
    expect(reports.length).toBe(1);
    expect(reports[0].method).toBe('POST');
  });

  it('об ошибке загрузки чанка скрипт тоже сообщает', () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', knownServerBuild: 'bbb222' });
    sandbox.loadDocument();
    const before = sandbox.fetches().filter((f) => f.url === '/api/debug/boot').length;

    sandbox.fire('error', chunkScriptError());

    const after = sandbox.fetches().filter((f) => f.url === '/api/debug/boot').length;
    // Два отчёта: об ошибке чанка и о самой перезагрузке (с её причиной).
    expect(after).toBe(before + 2);
  });

  it('отметка готовности шлёт отчёт на сервер (иначе «не отрисовалось» не отличить от нормы)', () => {
    const calls: { url: string; body: string }[] = [];
    const win: Record<string, unknown> = {
      fetch: (url: string, init?: { body?: string }) => {
        calls.push({ url, body: init?.body ?? '' });
        return Promise.resolve({ ok: true });
      },
    };

    markAppReady(win);

    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe('/api/debug/boot');
    expect(calls[0].body).toContain('"reason":"ready"');
  });

  it('отметка готовности: клиентский код помечает окно — inline-скрипт это видит', () => {
    const win: Record<string, unknown> = {};
    expect(isAppReady(win)).toBe(false);
    markAppReady(win);
    expect(isAppReady(win)).toBe(true);
  });

  it('отметка монтирования: документ живой, даже если данные ещё не пришли', () => {
    const win: Record<string, unknown> = {};
    expect(isAppMounted(win)).toBe(false);
    markAppMounted(win);
    expect(isAppMounted(win)).toBe(true);
    // Готовность (с данными) при этом не наступает - это разные вещи.
    expect(isAppReady(win)).toBe(false);
  });
});

/**
 * Решение AuthLoader: снимать ли лоадер и отмечать ли документ готовым.
 *
 * Ключевой случай — safety-fallback: он снимает лоадер, но документ готовым
 * НЕ делает и дальше отметку готовности НЕ блокирует. Раньше он выставлял тот
 * же флаг, что и нормальный путь, и документ, не ставший готовым за 10 с,
 * уже никогда не отмечался ⇒ сторож inline-скрипта перезагружал живой
 * документ (до 3 раз), а доска так и не появлялась.
 */
describe('decideAppReady: когда документ считается готовым', () => {
  it('авторизация и данные пришли — лоадер снимаем, готовность отмечаем', () => {
    expect(
      decideAppReady({ authSettled: true, dataSettled: true, fallbackFired: false }),
    ).toEqual({ hideLoader: true, markReady: true });
  });

  it('safety-fallback снял лоадер, но готовность потом отметить МОЖНО', () => {
    expect(
      decideAppReady({ authSettled: true, dataSettled: true, fallbackFired: true }),
    ).toEqual({ hideLoader: true, markReady: true });
  });

  it('данные ещё не пришли — готовность не отмечаем (сторож должен перезагрузить)', () => {
    expect(
      decideAppReady({ authSettled: true, dataSettled: false, fallbackFired: false }),
    ).toEqual({ hideLoader: false, markReady: false });
  });

  it('авторизация ещё идёт — готовность не отмечаем', () => {
    expect(
      decideAppReady({ authSettled: false, dataSettled: true, fallbackFired: false }),
    ).toEqual({ hideLoader: false, markReady: false });
  });

  it('fallback сработал, а данные не пришли — лоадер снят, готовность НЕ отмечена', () => {
    expect(
      decideAppReady({ authSettled: false, dataSettled: false, fallbackFired: true }),
    ).toEqual({ hideLoader: true, markReady: false });
  });

  it('в сторе уже есть данные (доска из снимка) — оверлей снимается сразу', () => {
    expect(
      decideAppReady({
        authSettled: true,
        dataSettled: false,
        hasBoardData: true,
        fallbackFired: false,
      }),
    ).toEqual({ hideLoader: true, markReady: true });
  });

  it('без данных в сторе оверлей ждёт первой загрузки', () => {
    expect(
      decideAppReady({
        authSettled: true,
        dataSettled: false,
        hasBoardData: false,
        fallbackFired: false,
      }),
    ).toEqual({ hideLoader: false, markReady: false });
  });
});

/**
 * Отчёт об уходе со страницы.
 *
 * Платформа (Telegram/ОС) может закрыть или перезагрузить WebView сама —
 * наш код об этом не знает, и по логам это выглядит как «документ пришёл
 * дважды, а мы ничего не перезагружали». Отчёт unload отделяет наши
 * перезагрузки (у них уже есть отчёт reload с причиной) от чужих.
 */
describe('отчёт об уходе со страницы', () => {
  it('уход (pagehide) без нашей перезагрузки — отчёт unload с причиной', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.fire('pagehide', {});

    const unload = sandbox.reports().find((r) => r.reason === 'unload');
    expect(unload).toBeTruthy();
    expect(unload?.cause).toBe('pagehide');
  });

  it('скрытие вкладки (visibilitychange -> hidden) — отчёт unload', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.setVisibility('hidden');
    sandbox.fire('visibilitychange', {});

    const unload = sandbox.reports().find((r) => r.reason === 'unload');
    expect(unload).toBeTruthy();
    expect(unload?.cause).toBe('hidden');
    expect(unload?.visibility).toBe('hidden');
  });

  it('наша собственная перезагрузка не выглядит как «уход платформы»', async () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222' });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    sandbox.fire('pagehide', {});

    expect(sandbox.reports().find((r) => r.reason === 'unload')).toBeUndefined();
  });
});

/**
 * Телеметрия загрузки документа: тип навигации и id документа.
 *
 * За один запуск приложения грузятся ДВА документа (ФАКТ, логи Production
 * 20.12: два boot и два board-paint на одно открытие). По отчётам нужно
 * понимать, какой из них видит пользователь, а какой — скрытый WebView.
 * Различать их позволяют тип навигации (navigate/reload/back_forward),
 * число редиректов и видимость документа в момент старта.
 */
describe('телеметрия загрузки документа', () => {
  it('отчёт boot содержит тип навигации, путь и видимость', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED, navType: 'reload', redirectCount: 2 });
    sandbox.loadDocument();

    const boot = sandbox.reports().find((r) => r.reason === 'boot');
    expect(boot).toBeTruthy();
    expect(boot?.navType).toBe('reload');
    expect(boot?.redirects).toBe(2);
    expect(boot?.vis).toBe('visible');
    expect(boot?.path).toBeNull();
  });

  it('у каждого документа свой id — по нему видно, где чей board-paint', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();
    const firstDoc = sandbox.reports().find((r) => r.reason === 'boot')?.doc;

    sandbox.loadDocument();
    const boots = sandbox.reports().filter((r) => r.reason === 'boot');
    expect(boots.length).toBe(2);
    expect(typeof firstDoc).toBe('string');
    expect(firstDoc).toHaveLength(8);
    // Два документа — два разных id.
    expect(boots[1].doc).not.toBe(boots[0].doc);
  });

  it('отчёт unload несёт тип навигации и id документа', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED, navType: 'navigate' });
    sandbox.loadDocument();

    sandbox.fire('pagehide', {});

    const unload = sandbox.reports().find((r) => r.reason === 'unload');
    expect(unload?.navType).toBe('navigate');
    expect(unload?.doc).toBe(sandbox.reports().find((r) => r.reason === 'boot')?.doc);
  });
});

/**
 * Отчёт о причине перезагрузки.
 *
 * До 20.12.2026 штатная перезагрузка «по сборке» была немой: inline-скрипт
 * отчитывался только по аварийным причинам (chunk/rejection/watchdog), и по
 * логам нельзя было отличить перезагрузку приложения от перезагрузки со
 * стороны Telegram/WebView. Теперь перед каждой перезагрузкой уходит отчёт с
 * причиной, а в любой отчёт входят счётчик попыток и служебные параметры.
 */
describe('отчёт о причине перезагрузки', () => {
  it('расхождение сборок: причина build, отчёт уходит ДО перехода', async () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222' });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    const reload = sandbox.reports().find((r) => r.reason === 'reload');
    expect(reload).toBeTruthy();
    expect(reload?.cause).toBe('build');
    expect(reload?.forBuild).toBe('bbb222');
    expect(sandbox.calls.replaced.length).toBe(1);
  });

  it('ошибка загрузки чанка при разошедшейся сборке: причина chunk', () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', knownServerBuild: 'bbb222' });
    sandbox.loadDocument();

    sandbox.fire('error', chunkScriptError());

    const reload = sandbox.reports().find((r) => r.reason === 'reload');
    expect(reload?.cause).toBe('chunk');
  });

  it('ошибка динамического импорта при разошедшейся сборке: причина rejection', () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222', knownServerBuild: 'bbb222' });
    sandbox.loadDocument();

    sandbox.fire('unhandledrejection', {
      reason: { name: 'TypeError', message: 'Failed to fetch dynamically imported module' },
    });

    const reload = sandbox.reports().find((r) => r.reason === 'reload');
    expect(reload?.cause).toBe('rejection');
  });

  it('сторож: причина watchdog', () => {
    const sandbox = createSandbox({ serverBuild: EMBEDDED });
    sandbox.loadDocument();

    sandbox.fireWatchdog();

    const reload = sandbox.reports().find((r) => r.reason === 'reload');
    expect(reload?.cause).toBe('watchdog');
  });

  it('в отчёте видны счётчик попыток и служебные параметры', () => {
    const now = Date.now();
    const sandbox = createSandbox({
      serverBuild: EMBEDDED,
      href: `https://onitask.vercel.app/flowboard?_r=${now}.1&_rb=bbb222`,
    });
    sandbox.loadDocument();

    const boot = sandbox.reports().find((r) => r.reason === 'boot');
    expect(boot).toBeTruthy();
    expect(boot?.attempt).toBe(1);
    expect(boot?.fresh).toBe(`${now}.1`);
    expect(boot?.guard).toBe('bbb222');
  });

  it('у перезагрузки причина всегда заполнена', async () => {
    const sandbox = createSandbox({ serverBuild: 'bbb222' });
    sandbox.loadDocument();
    await new Promise((r) => setTimeout(r, 0));

    const reloads = sandbox.reports().filter((r) => r.reason === 'reload');
    expect(reloads.length).toBeGreaterThan(0);
    for (const report of reloads) expect(report.cause).toBeTruthy();
  });
});

/**
 * Восстановление бюджета в здоровом документе (21.12.2026).
 *
 * ФАКТ по логам Production: документ уходит с экрана через 0,3-2,5 с после
 * готовности, поэтому таймер «прожил 15 с» не срабатывал никогда и бюджет
 * не восстанавливался — после трёх попыток автоматическое восстановление
 * отключалось навсегда.
 */
describe('бюджет восстанавливается в здоровом документе', () => {
  function createReadyWindow(storage: Record<string, string>) {
    const store = new Map(Object.entries(storage));
    let href = 'https://onitask.vercel.app/boards?_r=1000.3&_rb=bbb222';
    const win: Record<string, unknown> = {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
      location: { get href() { return href; } },
      history: {
        replaceState: (_a: unknown, _b: unknown, url: string) => {
          href = url;
        },
      },
      fetch: () => Promise.resolve({ ok: true }),
    };
    return { win, store, href: () => href };
  }

  it('готовый документ сбрасывает счётчик, гард и служебные параметры', () => {
    const env = createReadyWindow({
      [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS),
      [RELOAD_AT_KEY]: '1000',
      [RELOAD_FOR_BUILD_KEY]: 'bbb222',
    });

    markAppReady(env.win);

    expect(env.store.get(RELOAD_COUNT_KEY)).toBe('0');
    expect(env.store.get(RELOAD_AT_KEY)).toBe('0');
    expect(env.store.get(RELOAD_FOR_BUILD_KEY)).toBe('');
    expect(new URL(env.href()).searchParams.has(FRESH_PARAM)).toBe(false);
    expect(new URL(env.href()).searchParams.has(BUILD_PARAM)).toBe(false);
  });

  it('клиент отстаёт от серверной сборки — бюджет НЕ восстанавливается', () => {
    // Иначе документ на старом бандле «здоров» до следующей проверки сборки,
    // и восстановленный бюджет дал бы петлю перезагрузок.
    const env = createReadyWindow({ [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) });
    env.win[RELOAD_STATE_KEY] = { initiated: false, serverBuild: 'bbb222', attempts: 3 };

    markAppReady(env.win);

    expect(env.store.get(RELOAD_COUNT_KEY)).toBe(String(RELOAD_MAX_ATTEMPTS));
  });

  it('документ уже инициировал перезагрузку — бюджет НЕ восстанавливается', () => {
    const env = createReadyWindow({ [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) });
    env.win[RELOAD_STATE_KEY] = { initiated: true, serverBuild: null, attempts: 3 };

    expect(restoreReloadBudget(env.win)).toBe(false);
    expect(env.store.get(RELOAD_COUNT_KEY)).toBe(String(RELOAD_MAX_ATTEMPTS));
  });

  it('shouldRestoreBudget: правило целиком', () => {
    expect(
      shouldRestoreBudget({ ready: true, initiated: false, serverBuild: null, embeddedBuild: 'aaa' }),
    ).toBe(true);
    expect(
      shouldRestoreBudget({ ready: true, initiated: false, serverBuild: 'aaa', embeddedBuild: 'aaa' }),
    ).toBe(true);
    expect(
      shouldRestoreBudget({ ready: true, initiated: false, serverBuild: 'bbb', embeddedBuild: 'aaa' }),
    ).toBe(false);
    expect(
      shouldRestoreBudget({ ready: false, initiated: false, serverBuild: 'aaa', embeddedBuild: 'aaa' }),
    ).toBe(false);
    expect(
      shouldRestoreBudget({ ready: true, initiated: true, serverBuild: 'aaa', embeddedBuild: 'aaa' }),
    ).toBe(false);
  });
});

/**
 * Запасной экран: сломанный документ, который нельзя перезагрузить.
 *
 * Раньше в этом состоянии пользователь видел пустой тёмный экран без надписей.
 * Теперь документ обязан показать сообщение и кнопку — чёрного экрана быть не
 * может ни при каком исходе.
 */
describe('запасной экран вместо чёрного', () => {
  interface DomNode {
    tag: string;
    attrs: Record<string, string>;
    children: DomNode[];
    textContent: string;
    style: Record<string, string>;
    onclick?: () => void;
  }

  function runWithDom(storage: Record<string, string> = {}, serverBuild: string = EMBEDDED) {
    const replaced: string[] = [];
    const appended: DomNode[] = [];
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const store = new Map(Object.entries(storage));

    const makeNode = (tag: string): DomNode => {
      const node: DomNode = { tag, attrs: {}, children: [], textContent: '', style: {} };
      return node;
    };

    const doc = {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      body: {
        appendChild: (node: DomNode) => {
          appended.push(node);
        },
      },
      createElement: (tag: string) => {
        const node = makeNode(tag);
        (node as unknown as { setAttribute: (k: string, v: string) => void }).setAttribute = (
          k: string,
          v: string,
        ) => {
          node.attrs[k] = v;
        };
        (node as unknown as { appendChild: (c: DomNode) => void }).appendChild = (c: DomNode) => {
          node.children.push(c);
        };
        return node;
      },
    };

    const win: Record<string, unknown> = {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
      location: {
        href: 'https://onitask.vercel.app/boards',
        replace: (url: string) => {
          replaced.push(url);
        },
        assign: (url: string) => {
          replaced.push(url);
        },
        reload: () => {},
      },
      history: { replaceState: () => {} },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        (listeners[type] ??= []).push(fn);
      },
    };

    const fetchMock = async () => ({ ok: true, json: async () => ({ build: serverBuild }) });
    const script = buildReloadBootstrapScript(EMBEDDED);
    // eslint-disable-next-line no-new-func
    const fn = new Function(
      'window', 'document', 'fetch', 'setInterval', 'setTimeout', 'URL', 'performance',
      script,
    );
    fn(win, doc, fetchMock, () => {}, () => {}, URL, { getEntriesByType: () => [] });

    return {
      win,
      appended,
      replaced,
      store,
      fire: (type: string, event: unknown) => {
        for (const listener of listeners[type] ?? []) listener(event);
      },
    };
  }

  it('бюджет исчерпан + ошибка чанка: на экране сообщение и кнопка', async () => {
    const env = runWithDom({ [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) }, 'bbb222');

    env.fire('error', chunkScriptError());
    await new Promise((r) => setTimeout(r, 0));

    expect(env.replaced.length).toBe(0);
    expect(env.appended.length).toBe(1);
    const box = env.appended[0];
    expect(box.attrs['data-onitask-fallback']).toBe('1');
    expect(box.children.map((c) => c.tag)).toEqual(['div', 'div', 'button']);
    expect(box.children[2].textContent).toBe('Перезагрузить');
  });

  it('кнопка запасного экрана перезагружает документ вручную (бюджет не мешает)', async () => {
    const env = runWithDom({ [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) }, 'bbb222');
    env.fire('error', chunkScriptError());
    await new Promise((r) => setTimeout(r, 0));

    env.appended[0].children[2].onclick?.();

    expect(env.replaced.length).toBe(1);
    expect(new URL(env.replaced[0]).searchParams.get(FRESH_PARAM)).toBeTruthy();
  });

  it('живой документ запасной экран не показывает', async () => {
    const env = runWithDom({ [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) });
    // Приложение смонтировалось: ломать нечего, живой экран не перекрываем.
    env.win[RELOAD_APP_MOUNTED_FLAG] = true;

    env.fire('error', chunkScriptError());
    await new Promise((r) => setTimeout(r, 0));

    expect(env.appended.length).toBe(0);
  });
});
