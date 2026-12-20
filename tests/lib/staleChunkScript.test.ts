// Скрипт, который сервер отдаёт вместо чанка, удалённого деплоем.
//
// Тест ВЫПОЛНЯЕТ скрипт в песочнице (подменённые window/URL), а не ищет текст
// в исходнике (AGENTS.md §5).
//
// Зачем он нужен: документ, открытый в WebView ДО деплоя, ссылается на
// чанки, которых больше нет. Если логики восстановления внутри такого
// документа нет (он открыт до появления inline-скрипта), приложение остаётся
// с чёрным экраном вечно. Серверный скрипт чинит это для ЛЮБОГО
// протухшего документа.
//
// 20.12.2026: этот путь был единственным «немым» — по логам не было видно, что
// документ перезагрузился из-за чанка. Теперь скрипт шлёт отчёт на сервер
// (reason: 'stale-chunk'), и причину перезагрузки видно одним запросом к логам.
import { describe, expect, it } from 'vitest';
import { STALE_CHUNK_RELOAD_SCRIPT } from '@/lib/staleChunkScript';

interface RunResult {
  replaced: string[];
  reloaded: number;
  beacons: { url: string; body: string }[];
}

function runScript(href: string): RunResult {
  const replaced: string[] = [];
  const beacons: { url: string; body: string }[] = [];
  let reloaded = 0;
  const win = {
    location: {
      href,
      replace: (url: string) => {
        replaced.push(url);
      },
      reload: () => {
        reloaded += 1;
      },
    },
  };
  const nav = {
    sendBeacon: (url: string, blob: { parts: string[] }) => {
      beacons.push({ url, body: blob.parts.join('') });
      return true;
    },
  };
  class FakeBlob {
    parts: string[];
    constructor(parts: string[]) {
      this.parts = parts;
    }
  }
  // eslint-disable-next-line no-new-func
  const fn = new Function('window', 'navigator', 'Blob', 'URL', STALE_CHUNK_RELOAD_SCRIPT);
  fn(win, nav, FakeBlob, URL);
  return { replaced, reloaded, beacons };
}

describe('серверный скрипт восстановления протухшего документа', () => {
  it('перезагружает документ по свежему адресу', () => {
    const { replaced, reloaded } = runScript('https://onitask.vercel.app/boards');

    expect(replaced.length).toBe(1);
    expect(reloaded).toBe(0);
    const url = new URL(replaced[0]);
    expect(url.pathname).toBe('/boards');
    expect(url.searchParams.get('_r')).toMatch(/^\d+\.1$/);
  });

  it('продолжает счётчик попыток из адреса', () => {
    const { replaced } = runScript('https://onitask.vercel.app/boards?_r=1000.1');

    expect(replaced.length).toBe(1);
    expect(new URL(replaced[0]).searchParams.get('_r')).toMatch(/^\d+\.2$/);
  });

  it('бюджет: после трёх попыток перезагрузки нет (иначе петля)', () => {
    const { replaced, reloaded } = runScript('https://onitask.vercel.app/boards?_r=1000.3');

    expect(replaced.length).toBe(0);
    expect(reloaded).toBe(0);
  });

  it('испорченный параметр _r считается нулём попыток', () => {
    const { replaced } = runScript('https://onitask.vercel.app/boards?_r=abc');

    expect(replaced.length).toBe(1);
    expect(new URL(replaced[0]).searchParams.get('_r')).toMatch(/^\d+\.1$/);
  });

  it('не теряет остальные параметры и якорь', () => {
    const { replaced } = runScript('https://onitask.vercel.app/boards?view=stream#top');

    const url = new URL(replaced[0]);
    expect(url.pathname).toBe('/boards');
    expect(url.searchParams.get('view')).toBe('stream');
    expect(url.hash).toBe('#top');
  });
});

/**
 * Отчёт скрипта: причина перезагрузки должна быть видна в логах.
 */
describe('отчёт серверного скрипта протухшего документа', () => {
  it('шлёт отчёт с причиной stale-chunk перед перезагрузкой', () => {
    const { beacons, replaced } = runScript('https://onitask.vercel.app/boards');

    expect(beacons.length).toBe(1);
    expect(beacons[0].url).toBe('/api/debug/boot');
    const payload = JSON.parse(beacons[0].body) as { reason: string; attempt: number };
    expect(payload.reason).toBe('stale-chunk');
    expect(payload.attempt).toBe(1);
    expect(replaced.length).toBe(1);
  });

  it('в отчёте — номер попытки, который уходит в адрес', () => {
    const { beacons, replaced } = runScript('https://onitask.vercel.app/boards?_r=1000.1');

    const payload = JSON.parse(beacons[0].body) as { attempt: number };
    expect(payload.attempt).toBe(2);
    expect(new URL(replaced[0]).searchParams.get('_r')).toMatch(/^\d+\.2$/);
  });

  it('исчерпанный бюджет: ни отчёта, ни перезагрузки', () => {
    const { beacons, replaced, reloaded } = runScript('https://onitask.vercel.app/boards?_r=1000.3');

    expect(beacons.length).toBe(0);
    expect(replaced.length).toBe(0);
    expect(reloaded).toBe(0);
  });
});
