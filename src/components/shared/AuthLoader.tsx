'use client';

import React from 'react';
import { useTelegramAuth } from '@/hooks/useTelegramAuth';
import { useData } from '@/contexts/DataContext';
import { GlobalLoader } from './GlobalLoader';
import { GlobalLoaderVisibleContext } from './GlobalLoaderContext';
import { markPerf, reportPerf } from '@/lib/perf/timings';
import { decideAppReady, markAppMounted, markAppReady } from '@/lib/reloadPolicy';

/**
 * AuthLoader — управляет глобальным лоадером на основе состояния авторизации.
 *
 * PERF-07: минимальная задержка снижена 400ms → 120ms. Раньше 400ms + 300ms
 * fade-out в GlobalLoader давали до 0.7s «мёртвой» паузы ПОСЛЕ того, как данные
 * уже пришли (на каждом запуске). 120ms достаточно, чтобы не мигать на кэш-хитах.
 */

const LOADER_MIN_DISPLAY_MS = 120;

interface AuthLoaderProps {
  children: React.ReactNode;
}

export function AuthLoader({ children }: AuthLoaderProps) {
  const { isLoading, error } = useTelegramAuth();
  const { firstLoadDone, dataError, state } = useData();
  const [visible, setVisible] = React.useState(true);
  // Готовность отмечается ОДИН раз. Флаг готовности и флаг «лоадер снят» —
  // разные вещи: safety-fallback снимает лоадер, но не делает документ
  // готовым (см. комментарий ниже).
  const readyMarkedRef = React.useRef(false);
  const fallbackFiredRef = React.useRef(false);
  // В0-инструментация: сколько миллисекунд оверлей висел на экране.
  const mountedAtRef = React.useRef(Date.now());
  // В сторе уже есть данные (например, доска нарисована из снимка) - тогда
  // оверлей снимаем сразу, а сеть обновит доску в фоне.
  const hasBoardData = state.tasks.items.length > 0 || !!state.metrics.data;

  // Приложение смонтировалось: документ живой, даже если данные ещё идут.
  // Сторож перезагрузки смотрит на этот флаг, а не на готовность с данными.
  React.useEffect(() => {
    markAppMounted(typeof window === 'undefined' ? null : window);
  }, []);

  React.useEffect(() => {
    // Release the loader when auth AND (first data load OR a data/auth error) resolve.
    // Without `dataError`/`error` here, any failure (or a brand-new user with no
    // workspace, where loadBoardsData is never called) leaves the GlobalLoader
    // visible forever and masks the error screens behind it.
    const decision = decideAppReady({
      authSettled: !isLoading,
      dataSettled: Boolean(firstLoadDone || dataError || error),
      hasBoardData,
      fallbackFired: fallbackFiredRef.current,
    });
    if (!decision.hideLoader || readyMarkedRef.current) return;
    // Keep loader visible for minimum display time to prevent flash
    const timer = setTimeout(() => {
      if (!decision.markReady) {
        setVisible(false);
        return;
      }
      readyMarkedRef.current = true;
      markPerf('ui:ready'); // PERF-06
      setVisible(false);
      // Интерфейс отрисован: inline-скрипт (сторож) узнаёт об этом по
      // флагу и поймёт, что документ здоров.
      markAppReady(typeof window === 'undefined' ? null : window, {
        loaderMs: Date.now() - mountedAtRef.current,
      });
      reportPerf(); // PERF-06: разовый отчёт по фазам boot (только при ?perf=1)
    }, LOADER_MIN_DISPLAY_MS);
    return () => clearTimeout(timer);
  }, [isLoading, firstLoadDone, dataError, error, hasBoardData]);

  // PERF-06: фиксируем момент готовности данных (до отрисовки UI).
  React.useEffect(() => {
    if (firstLoadDone) markPerf('data:done');
  }, [firstLoadDone]);

  // Safety fallback: never block the whole UI for more than 10s,
  // regardless of unresolved auth/data state (e.g. hung fetch).
  React.useEffect(() => {
    const fallback = setTimeout(() => {
      fallbackFiredRef.current = true;
      setVisible(false);
      // Готовность НЕ отмечаем: safety-fallback снимает лоадер на всякий
      // случай, приложение при этом может быть не готово (зависла
      // авторизация или данные). Иначе сторож inline-скрипта решил бы,
      // что документ здоров, и не перезагрузил бы его.
      //
      // И НЕ блокируем отметку готовности: раньше здесь ставился тот же флаг,
      // что и в нормальном пути, и документ, не ставший готовым за 10 с, уже
      // никогда не отмечался ⇒ сторож перезагружал живого пользователя (до 3
      // раз), а доска так и не появлялась.
    }, 10000);
    return () => clearTimeout(fallback);
  }, []);

  return (
    <>
      <GlobalLoader ready={!visible} />
      <GlobalLoaderVisibleContext.Provider value={visible}>
        {children}
      </GlobalLoaderVisibleContext.Provider>
    </>
  );
}