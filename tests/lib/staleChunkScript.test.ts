// Скрипт, который сервер отдаёт вместо чанка, удалённого деплоем.
//
// Тест ВЫПОЛНЯЕТ скрипт в песочнице (подменённые window/URL), а не ищет текст
// в исходнике (AGENTS.md §5).
//
// Зачем он нужен: документ, открытый в WebView ДО деплоя, ссылается на
// чанки, которых больше нет. Если логики восстановления внутри такого
// документа нет (он открыт до появления inline-скрипта), приложение остаётся
// с чёрным экраном навсегда. Серверный скрипт чинит это для ЛЮБОГО
// протухшего документа.
import { describe, expect, it } from 'vitest';
import { STALE_CHUNK_RELOAD_SCRIPT } from '@/lib/staleChunkScript';

function runScript(href: string) {
  const replaced: string[] = [];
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
  // eslint-disable-next-line no-new-func
  const fn = new Function('window', 'URL', STALE_CHUNK_RELOAD_SCRIPT);
  fn(win, URL);
  return { replaced, reloaded };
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
