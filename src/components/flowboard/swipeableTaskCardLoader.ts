'use client';

/**
 * Загрузчик ленивого чанка карточек задач.
 *
 * Шторка колонки рендерит карточки через React.lazy, и пока чанк не загружен,
 * на месте карточек стоит fallback Suspense — серые блоки (скелетон). Задачи к
 * этому моменту уже в сторе, ждать приходится только JS.
 *
 * Загрузчик один на всех: его зовут и lazy(), и предзагрузка, поэтому прогретый
 * чанк не грузится второй раз.
 */

import type { ComponentType } from 'react';
import type { SwipeableTaskCardProps } from './SwipeableTaskCard';

/** Загрузить модуль карточки (webpack-чанк). */
export function loadSwipeableTaskCard(): Promise<{
  default: ComponentType<SwipeableTaskCardProps>;
}> {
  return import('./SwipeableTaskCard').then((mod) => ({
    default: mod.SwipeableTaskCard,
  }));
}

/**
 * Прогреть чанк карточек заранее — чтобы к тапу по колонке он уже был готов.
 *
 * Возвращает промис загрузки. Ошибку глотает: предзагрузка — оптимизация,
 * её отказ не должен ломать страницу (карточки догрузятся при открытии).
 */
export function preloadSwipeableTaskCard(): Promise<void> {
  return loadSwipeableTaskCard().then(
    () => undefined,
    () => undefined,
  );
}
