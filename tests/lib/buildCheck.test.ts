import { describe, expect, it } from 'vitest';
import { shouldReloadForBuild } from '@/lib/buildCheck';

/**
 * Регресс: после деплоя старая вкладка запрашивает удалённые чанги прежней
 * сборки (404) и падает с «Application error». Клиент обязан сам взять
 * свежий бандл — но ровно один раз, иначе получится петля перезагрузок.
 */
describe('shouldReloadForBuild', () => {
  it('перезагружает, когда сервер отдаёт другую сборку', () => {
    expect(
      shouldReloadForBuild({ clientBuild: 'aaa111', serverBuild: 'bbb222' }),
    ).toBe(true);
  });

  it('не перезагружает, когда сборки совпадают', () => {
    expect(
      shouldReloadForBuild({ clientBuild: 'aaa111', serverBuild: 'aaa111' }),
    ).toBe(false);
  });

  it('не перезагружает без сведений о сборке', () => {
    expect(shouldReloadForBuild({ clientBuild: '', serverBuild: 'bbb222' })).toBe(false);
    expect(shouldReloadForBuild({ clientBuild: 'aaa111', serverBuild: '' })).toBe(false);
    expect(shouldReloadForBuild({ clientBuild: null, serverBuild: null })).toBe(false);
  });

  it('не перезагружает повторно на ту же сборку — иначе петля', () => {
    expect(
      shouldReloadForBuild({
        clientBuild: 'aaa111',
        serverBuild: 'bbb222',
        alreadyReloadedFor: 'bbb222',
      }),
    ).toBe(false);
  });

  it('перезагружает, если сервер отдаёт уже новую сборку', () => {
    expect(
      shouldReloadForBuild({
        clientBuild: 'aaa111',
        serverBuild: 'ccc333',
        alreadyReloadedFor: 'bbb222',
      }),
    ).toBe(true);
  });
});
