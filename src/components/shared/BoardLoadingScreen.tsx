'use client';

import React from 'react';
import { GlobalLoader } from './GlobalLoader';
import { useGlobalLoaderVisible } from './GlobalLoaderContext';

/**
 * Экран загрузки доски — ТОТ ЖЕ полноэкранный оверлей, что и глобальный.
 *
 * ЗАЧЕМ. Раньше у доски был собственный полноэкранный экран загрузки
 * (другой лоадер, другие надписи). Глобальный оверлей снимается по данным
 * или по safety-fallback через 10 с — и если доска к этому моменту ещё не
 * готова, пользователь видел смену одной картинки на другую. Это и есть
 * «моргание» внутри одного документа.
 *
 * Теперь оба состояния выглядят одинаково: картинка не меняется, пока доска
 * не появится.
 */
export function BoardLoadingScreen() {
  // Пока AuthLoader уже показывает глобальный оверлей, второй не нужен:
  // иначе в DOM два полноэкранных загрузчика одновременно (двойной кадр
  // при снятии и лишний ререндер). Когда оверлей снят (safety-fallback или
  // повтор загрузки после застревания) — показываем свой.
  const authOverlayVisible = useGlobalLoaderVisible();
  if (authOverlayVisible) return null;
  return <GlobalLoader ready={false} />;
}
