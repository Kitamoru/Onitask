'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Состояние активного поиска — общий стор, а не React-контекст.
 *
 * Почему не контекст: нижнее меню живёт в layout, а страницы с поиском — в
 * children. Провайдер, вложенный в страницу, до меню не доходит вообще
 * (потомок не видит контекст соседнего поддерева) — меню оставалось висеть
 * над клавиатурой и перекрывало выдачу. Стор решает это: он общий для всех
 * страниц приложения.
 *
 * Стор, а не провайдер, ещё и по причине рендеров: состояние провайдера в
 * layout перерисовывало бы всё дерево на каждый символ запроса. Здесь
 * перерисовываются только потребители (страница и меню).
 */
export interface SearchActiveState {
  /** В запросе есть текст — поиск идёт, содержимое экрана скрыто. */
  searchActive: boolean;
  /** Поле поиска в фокусе — на экране клавиатура. */
  searchFocused: boolean;
}

let state: SearchActiveState = { searchActive: false, searchFocused: false };
const listeners = new Set<() => void>();

function emit(next: SearchActiveState) {
  state = next;
  for (const listener of listeners) listener();
}

export function setSearchActive(active: boolean): void {
  if (state.searchActive === active) return;
  emit({ ...state, searchActive: active });
}

export function setSearchFocused(focused: boolean): void {
  if (state.searchFocused === focused) return;
  emit({ ...state, searchFocused: focused });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): SearchActiveState {
  return state;
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * Сброс поиска при смене маршрута ДО отрисовки нового экрана.
 *
 * ФАКТ: при переходе из поиска «Стола» (/boards) на /flowboard стор ещё хранит
 * searchActive=true (старая страница размонтируется только в коммите), и
 * FlowBoard первый кадр рисуется со скрытыми «Статусами задач», а после
 * cleanup старого TaskSearch они появляются — экран дёргается. Layout-эффект
 * сбрасывает состояние до paint, поэтому первый кадр уже правильный.
 */
export function useResetSearchOnRouteChange(): void {
  const pathname = usePathname();
  const previous = useRef(pathname);
  useIsomorphicLayoutEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    setSearchActive(false);
    setSearchFocused(false);
  }, [pathname]);
}

/**
 * Только флаг «в поиске есть текст».
 *
 * FlowBoardPage нужен исключительно он: подписка на весь объект заставляла
 * страницу перерисовываться на каждый focus/blur поля поиска, то есть ровно в
 * момент анимации клавиатуры. Selector возвращает примитив — подписчик
 * получает ре-рендер только при смене searchActive.
 */
export function useSearchActiveFlag(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => state.searchActive,
    () => state.searchActive,
  );
}

export interface SearchActiveContextValue extends SearchActiveState {
  setSearchActive: (active: boolean) => void;
  setSearchFocused: (focused: boolean) => void;
}

/**
 * Состояние поиска для экрана и для нижнего меню.
 *
 * Потребители: /boards и /flowboard (скрыть содержимое экрана на время поиска),
 * AiTaskCreator → BottomMenu (спрятать меню, пока открыта клавиатура).
 */
export function useSearchActive(): SearchActiveContextValue {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(
    () => ({
      searchActive: snapshot.searchActive,
      searchFocused: snapshot.searchFocused,
      setSearchActive,
      setSearchFocused,
    }),
    [snapshot],
  );
}
