// Правила перезагрузки при разошедшейся сборке.
//
// Тест выполняет код (чистые функции из src/lib/reloadPolicy.ts), а не ищет
// текст в исходнике (AGENTS.md §5).
//
// Что здесь закрывается: после деплоя старый клиент просит чанги, которых
// уже нет (404 → «Failed to fetch dynamically imported module»). Раньше
// перезагрузка шла через window.location.reload(), и WebView (Telegram)
// мог снова отдать из кэша тот же устаревший HTML — приложение грузилось
// несколько раз подряд и уходило в чёрный экран. Теперь перезагрузка идёт
// с параметром-антикэшем (новый ключ кэша), а повторы ограничены окном,
// чтобы не было бесконечной петли.
import { describe, expect, it } from 'vitest';
import {
  FRESH_PARAM,
  buildFreshUrl,
  isChunkLoadError,
  shouldReloadForChunkError,
  stripFreshParam,
} from '@/lib/reloadPolicy';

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

describe('stripFreshParam — чистка адресной строки', () => {
  it('убирает служебный параметр, остальное сохраняет', () => {
    const url = new URL(stripFreshParam(buildFreshUrl('https://x.app/flowboard?view=stream', 1000)));

    expect(url.searchParams.has(FRESH_PARAM)).toBe(false);
    expect(url.searchParams.get('view')).toBe('stream');
  });

  it('URL без служебного параметра не меняется по смыслу', () => {
    expect(stripFreshParam('https://x.app/flowboard')).toBe('https://x.app/flowboard');
  });
});

describe('shouldReloadForChunkError — без петли перезагрузок', () => {
  const chunkError = {
    name: 'ChunkLoadError',
    message: 'Loading chunk 123 failed.',
  };

  it('ошибка загрузки чанка без предыдущей перезагрузки — перезагружаем', () => {
    expect(
      shouldReloadForChunkError({ error: chunkError, lastReloadAt: 0, now: 10_000 }),
    ).toBe(true);
  });

  it('в пределах окна защиты — не перезагружаем (иначе петля)', () => {
    expect(
      shouldReloadForChunkError({
        error: chunkError,
        lastReloadAt: 10_000,
        now: 10_000 + 30_000,
      }),
    ).toBe(false);
  });

  it('после окна защиты — снова можно перезагрузить', () => {
    expect(
      shouldReloadForChunkError({
        error: chunkError,
        lastReloadAt: 10_000,
        now: 10_000 + 61_000,
      }),
    ).toBe(true);
  });

  it('ошибка не про чанк — не перезагружаем', () => {
    expect(
      shouldReloadForChunkError({
        error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'x')" },
        lastReloadAt: 0,
        now: 10_000,
      }),
    ).toBe(false);
  });

  it('ошибки нет — не перезагружаем', () => {
    expect(shouldReloadForChunkError({ error: null, now: 10_000 })).toBe(false);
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
