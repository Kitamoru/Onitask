// Правила перезагрузки и восстановления после деплоя.
//
// Тесты ВЫПОЛНЯЮТ код (чистые функции из src/lib/reloadPolicy.ts, реальный
// requestReload из src/lib/hardReload.ts и inline-скрипт из
// src/lib/reloadBootstrap.ts, запущенный в песочнице), а не ищут текст в
// исходнике (AGENTS.md §5).
//
// Что здесь закрывается: после деплоя Vercel удаляет чанки прежнего бандла,
// и открытая вкладка падает («Failed to fetch dynamically imported module» →
// чёрный экран). Логика перезагрузки, жившая в компоненте приложения, сама
// лежала в удалённом чанке — перезагрузиться было нечем. Теперь восстановление
// живёт в inline-скрипте внутри HTML и срабатывает до загрузки чанков.
import { describe, expect, it, afterEach } from 'vitest';
import {
  FRESH_PARAM,
  RELOAD_AT_KEY,
  RELOAD_COUNT_KEY,
  RELOAD_FOR_BUILD_KEY,
  RELOAD_MAX_ATTEMPTS,
  RELOAD_MIN_GAP_MS,
  buildFreshUrl,
  isChunkLoadError,
  markReloadAttempt,
  readReloadState,
  shouldReloadWithinWindow,
} from '@/lib/reloadPolicy';
import { buildReloadBootstrapScript } from '@/lib/reloadBootstrap';

describe('buildFreshUrl — обход кэша документа', () => {
  it('добавляет параметр-антикэш', () => {
    const url = new URL(buildFreshUrl('https://onitask.vercel.app/flowboard', 1755612345678));

    expect(url.searchParams.get(FRESH_PARAM)).toBe('1755612345678');
  });

  it('перезаписывает прежний параметр — второй вызов даёт новый ключ кэша', () => {
    const first = buildFreshUrl('https://onitask.vercel.app/', 1000);
    const second = buildFreshUrl(first, 2000);

    expect(second).not.toBe(first);
    expect(new URL(second).searchParams.get(FRESH_PARAM)).toBe('2000');
  });

  it('не теряет остальные параметры и якорь', () => {
    const url = new URL(
      buildFreshUrl('https://onitask.vercel.app/flowboard?view=stream#top', 1000),
    );

    expect(url.pathname).toBe('/flowboard');
    expect(url.searchParams.get('view')).toBe('stream');
    expect(url.hash).toBe('#top');
  });
});

describe('счётчик перезагрузок — общий бюджет попыток', () => {
  function fakeStorage(initial: Record<string, string> = {}) {
    const map = new Map(Object.entries(initial));
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      map,
    };
  }

  it('пустое хранилище — перезагрузок ещё не было', () => {
    const state = readReloadState(fakeStorage());

    expect(state.lastReloadAt).toBe(0);
    expect(state.attempts).toBe(0);
  });

  it('попытка помечается и увеличивает счётчик', () => {
    const storage = fakeStorage();

    markReloadAttempt(storage, 5000);

    const state = readReloadState(storage);
    expect(state.lastReloadAt).toBe(5000);
    expect(state.attempts).toBe(1);
  });

  it('недоступное хранилище не ломает правила', () => {
    const broken = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
    };

    expect(readReloadState(broken)).toEqual({ lastReloadAt: 0, attempts: 0 });
    expect(() => markReloadAttempt(broken, 1000)).not.toThrow();
  });

  it('в пределах минимального интервала — не перезагружаем', () => {
    expect(
      shouldReloadWithinWindow({
        lastReloadAt: 10_000,
        attempts: 1,
        now: 10_000 + RELOAD_MIN_GAP_MS - 1,
      }),
    ).toBe(false);
  });

  it('после интервала — перезагружаем', () => {
    expect(
      shouldReloadWithinWindow({
        lastReloadAt: 10_000,
        attempts: 1,
        now: 10_000 + RELOAD_MIN_GAP_MS,
      }),
    ).toBe(true);
  });

  it('лимит попыток исчерпан — не перезагружаем (иначе петля)', () => {
    expect(
      shouldReloadWithinWindow({
        lastReloadAt: 10_000,
        attempts: RELOAD_MAX_ATTEMPTS,
        now: 10_000 + 60_000,
      }),
    ).toBe(false);
  });
});

describe('isChunkLoadError — распознавание устаревших чанков', () => {
  it('узнаёт ошибки загрузки чанка', () => {
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 123 failed.' })).toBe(true);
    expect(
      isChunkLoadError({ name: 'Error', message: 'Failed to fetch dynamically imported module: /_next/x.js' }),
    ).toBe(true);
  });

  it('обычную ошибку не считает загрузкой чанка', () => {
    expect(
      isChunkLoadError({ name: 'TypeError', message: "Cannot read properties of undefined (reading 'next_cursor')" }),
    ).toBe(false);
  });
});

/**
 * Песочница для inline-скрипта: подменяет window/document/fetch и выполняет
 * скрипт как есть. Так проверяется поведение РЕАЛЬНОГО кода, который уедет
 * в HTML, а не его текст.
 */
function runBootstrap(opts: {
  buildSha: string;
  serverBuild: string;
  storage?: Record<string, string>;
}) {
  const store = new Map(Object.entries(opts.storage ?? {}));
  const calls: { replaced: string[]; reloaded: string[] } = { replaced: [], reloaded: [] };
  const listeners: Record<string, ((e: unknown) => void)[]> = {};

  const win: Record<string, unknown> = {
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    },
    location: {
      href: 'https://onitask.vercel.app/flowboard',
      search: '',
      replace: (url: string) => {
        calls.replaced.push(url);
      },
      reload: () => {
        calls.reloaded.push('reload');
      },
    },
    history: {
      replaceState: () => {},
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (listeners[type] ??= []).push(fn);
    },
  };

  const doc = {
    visibilityState: 'visible',
    addEventListener: () => {},
  };

  const fetchMock = async () => ({
    ok: true,
    json: async () => ({ build: opts.serverBuild }),
  });

  const script = buildReloadBootstrapScript(opts.buildSha);
  // eslint-disable-next-line no-new-func
  const fn = new Function('window', 'document', 'fetch', 'setInterval', 'URL', script);
  fn(win, doc, fetchMock, () => 0, URL);

  const fire = (type: string, event: unknown) => {
    for (const l of listeners[type] ?? []) l(event);
  };

  return { calls, store, fire };
}

describe('inline-скрипт восстановления (реально исполняется)', () => {
  it('при разошедшейся сборке перезагружает страницу с обходом кэша', async () => {
    const { calls } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'bbb222' });
    await new Promise((r) => setTimeout(r, 10));

    expect(calls.replaced.length).toBe(1);
    const url = new URL(calls.replaced[0]);
    expect(url.searchParams.get(FRESH_PARAM)).toBeTruthy();
    expect(url.pathname).toBe('/flowboard');
  });

  it('при совпавшей сборке не перезагружает', async () => {
    const { calls } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'aaa111' });
    await new Promise((r) => setTimeout(r, 10));

    expect(calls.replaced.length).toBe(0);
  });

  it('ошибка загрузки чанка (событие error на script) вызывает перезагрузку', () => {
    const { calls, fire } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'aaa111' });

    fire('error', { target: { src: 'https://onitask.vercel.app/_next/static/chunks/app/page-123.js' } });

    expect(calls.replaced.length).toBe(1);
    expect(new URL(calls.replaced[0]).searchParams.get(FRESH_PARAM)).toBeTruthy();
  });

  it('ошибка загрузки чанка (unhandledrejection) вызывает перезагрузку', () => {
    const { calls, fire } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'aaa111' });

    fire('unhandledrejection', {
      reason: { name: 'TypeError', message: 'Failed to fetch dynamically imported module' },
    });

    expect(calls.replaced.length).toBe(1);
  });

  it('ошибка НЕ про чанк (404 картинки) перезагрузку не вызывает', () => {
    const { calls, fire } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'aaa111' });

    fire('error', { target: { src: 'https://onitask.vercel.app/_next/static/media/avatar.woff2' } });

    expect(calls.replaced.length).toBe(0);
  });

  it('серия ошибок чанка НЕ даёт серию перезагрузок (окно между попытками)', () => {
    const { calls, fire } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'aaa111' });

    for (let i = 0; i < RELOAD_MAX_ATTEMPTS + 5; i += 1) {
      fire('error', { target: { src: 'https://onitask.vercel.app/_next/static/chunks/app/page-123.js' } });
    }

    expect(calls.replaced.length).toBe(1);
  });

  it('исчерпанный лимит попыток — перезагрузки больше нет', () => {
    const { calls, fire } = runBootstrap({
      buildSha: 'aaa111',
      serverBuild: 'aaa111',
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });

    fire('error', { target: { src: 'https://onitask.vercel.app/_next/static/chunks/app/page-123.js' } });

    expect(calls.replaced.length).toBe(0);
  });

  it('повторная перезагрузка под ту же серверную сборку НЕ делается (бесконечная петля)', async () => {
    // Сборка уже помечена как «перезагружались» — второй заход ничего не даст:
    // HTML всё ещё отдаёт кэш, и клиент уйдёт в бесконечный цикл.
    const { calls } = runBootstrap({
      buildSha: 'aaa111',
      serverBuild: 'bbb222',
      storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(calls.replaced.length).toBe(0);
  });

  it('исчерпанный бюджет: сборка НЕ помечается, иначе восстановление заблокировано навсегда', async () => {
    const { calls, store } = runBootstrap({
      buildSha: 'aaa111',
      serverBuild: 'bbb222',
      storage: { [RELOAD_COUNT_KEY]: String(RELOAD_MAX_ATTEMPTS) },
    });
    await new Promise((r) => setTimeout(r, 10));

    // Бюджет исчерпан — перезагрузки нет.
    expect(calls.replaced.length).toBe(0);
    // И сборка не помечена: когда бюджет восстановится, восстановление должно
    // сработать. Пометка «уже перезагружались» до успеха блокировала бы его
    // навсегда.
    expect(store.get(RELOAD_FOR_BUILD_KEY)).toBeUndefined();
  });

  it('новая серверная сборка — перезагрузка разрешена', async () => {
    const { calls } = runBootstrap({
      buildSha: 'aaa111',
      serverBuild: 'ccc333',
      storage: { [RELOAD_FOR_BUILD_KEY]: 'bbb222' },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(calls.replaced.length).toBe(1);
  });

  it('счётчик попыток общий с React-механизмами (те же ключи sessionStorage)', async () => {
    const { store } = runBootstrap({ buildSha: 'aaa111', serverBuild: 'bbb222' });
    await new Promise((r) => setTimeout(r, 10));

    expect(store.get(RELOAD_AT_KEY)).toBeTruthy();
    expect(store.get(RELOAD_COUNT_KEY)).toBe('1');
  });
});

/**
 * requestReload — единственная точка перезагрузки для React-механизма
 * (ErrorScreen). Она делит бюджет с inline-скриптом: если скрипт уже
 * перезагружал страницу, React-механизм молчит.
 */
describe('requestReload — общий бюджет с inline-скриптом', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  function stubWindow(store: Map<string, string>) {
    const replaced: string[] = [];
    (globalThis as { window?: unknown }).window = {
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
        reload: () => {},
      },
      history: { replaceState: () => {} },
    };
    return replaced;
  }

  it('перезагружает и помечает попытку', async () => {
    const store = new Map<string, string>();
    const replaced = stubWindow(store);
    const { requestReload } = await import('@/lib/hardReload');

    expect(requestReload(1000)).toBe(true);
    expect(replaced.length).toBe(1);
    expect(store.get(RELOAD_COUNT_KEY)).toBe('1');
  });

  it('второй вызов в пределах окна — отказ (петля перезагрузок)', async () => {
    const store = new Map<string, string>();
    const replaced = stubWindow(store);
    const { requestReload } = await import('@/lib/hardReload');

    expect(requestReload(1000)).toBe(true);
    expect(requestReload(2000)).toBe(false);
    expect(replaced.length).toBe(1);
  });

  it('после исчерпания лимита — отказ (показываем экран ошибки)', async () => {
    const store = new Map<string, string>([[RELOAD_COUNT_KEY, String(RELOAD_MAX_ATTEMPTS)]]);
    const replaced = stubWindow(store);
    const { requestReload } = await import('@/lib/hardReload');

    expect(requestReload(1000)).toBe(false);
    expect(replaced.length).toBe(0);
  });

  it('попытка, сделанная inline-скриптом, блокирует React-механизм', async () => {
    const store = new Map<string, string>();
    const replaced = stubWindow(store);
    const { requestReload } = await import('@/lib/hardReload');

    // inline-скрипт уже перезагрузил страницу в этой сессии
    store.set(RELOAD_AT_KEY, '1000');
    store.set(RELOAD_COUNT_KEY, '1');

    expect(requestReload(1000 + RELOAD_MIN_GAP_MS)).toBe(true);
    expect(requestReload(1000 + RELOAD_MIN_GAP_MS)).toBe(false);
    expect(replaced.length).toBe(1);
  });
});
