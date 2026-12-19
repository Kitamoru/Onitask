'use client';

import { useEffect } from 'react';
import { BUILD_SHA } from '@/lib/buildInfo';
import { shouldReloadForBuild } from '@/lib/buildCheck';
import { cleanFreshParam, hardReload } from '@/lib/hardReload';

const CHECK_INTERVAL_MS = 60_000;
const RELOAD_FLAG = 'onitask_reload_for_build';

/**
 * Сторож версии: сверяет сборку клиента с серверной.
 *
 * После деплоя Vercel удаляет чанги прежнего бандла, а открытая вкладка
 * продолжает запрашивать именно их — и получает 404. В Next.js это
 * превращается в «Failed to fetch dynamically imported module» и страницу
 * «Application error»: приложение выглядит сломанным, хотя сервер цел.
 * Здесь клиент сам узнаёт, что сборка разошлась, и перезагружается.
 */
export function BuildWatcher() {
  useEffect(() => {
    // Убираем служебный параметр-антикэш из адресной строки: он нужен был
    // только чтобы перезагрузка прошла мимо кэша WebView.
    cleanFreshParam();

    if (!BUILD_SHA || BUILD_SHA === 'dev' || BUILD_SHA === 'local') return;

    const check = async () => {
      try {
        const res = await fetch('/api/build', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { build?: string };
        const serverBuild = typeof data?.build === 'string' ? data.build : '';
        // Мягкое обновление: одна перезагрузка на серверную сборку за сессию.
        // Если сборка не доехала (деплой завис), вкладка не уйдёт в петлю.
        const alreadyReloadedFor = sessionStorage.getItem(RELOAD_FLAG);
        if (!shouldReloadForBuild({ clientBuild: BUILD_SHA, serverBuild, alreadyReloadedFor })) return;
        sessionStorage.setItem(RELOAD_FLAG, serverBuild);
        // С обходом кэша документа: обычный reload() в WebView может снова
        // отдать старый HTML, и приложение уйдёт в цикл перезагрузок.
        hardReload();
      } catch {
        /* сеть недоступна — не причина перезагружать страницу */
      }
    };

    const timer = setInterval(() => {
      void check();
    }, CHECK_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    void check();

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return null;
}
