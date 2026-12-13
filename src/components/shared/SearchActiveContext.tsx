'use client';

import { useMemo, useSyncExternalStore } from 'react';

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
