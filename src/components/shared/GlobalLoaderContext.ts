'use client';

import { createContext, useContext } from 'react';

/**
 * Виден ли сейчас глобальный оверлей AuthLoader.
 *
 * Нужен, чтобы страница не рисовала второй полноэкранный загрузчик поверх
 * уже видимого: два GlobalLoader в DOM дают два независимых состояния и
 * лишнюю смену кадров при загрузке. По умолчанию false — вне провайдера
 * (например, в изолированных тестах) страница показывает свой загрузчик.
 */
export const GlobalLoaderVisibleContext = createContext(false);

export function useGlobalLoaderVisible(): boolean {
  return useContext(GlobalLoaderVisibleContext);
}
