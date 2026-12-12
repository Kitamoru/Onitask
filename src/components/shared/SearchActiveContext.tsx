'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

interface SearchActiveContextValue {
  searchActive: boolean;
  setSearchActive: (active: boolean) => void;
}

const SearchActiveContext = createContext<SearchActiveContextValue | undefined>(
  undefined,
);

/**
 * Провидер состояния активного поиска.
 *
 * Страницы /boards и /flowboard устанавливают searchActive = true, пока
 * открыт поиск (клавиатура на экране). AiTaskCreator читает это состояние
 * и скрывает BottomMenu, пока клавиатура активна, чтобы меню не «плыло»
 * над клавиатурой в resize-режиме Android WebView.
 */
export function SearchActiveProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [searchActive, setSearchActive] = useState(false);
  return (
    <SearchActiveContext.Provider value={{ searchActive, setSearchActive }}>
      {children}
    </SearchActiveContext.Provider>
  );
}

export function useSearchActive(): SearchActiveContextValue {
  const ctx = useContext(SearchActiveContext);
  if (!ctx) {
    throw new Error(
      'useSearchActive must be used within SearchActiveProvider',
    );
  }
  return ctx;
}
