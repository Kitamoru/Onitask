import { describe, it, expect } from 'vitest';
import {
  loadSwipeableTaskCard,
  preloadSwipeableTaskCard,
} from '../../src/components/flowboard/swipeableTaskCardLoader';

/**
 * PERF: чанк карточек задач грузится лениво (React.lazy), и без предзагрузки
 * первое открытие шторки колонки показывает серые скелетоны (fallback Suspense),
 * хотя задачи к этому моменту уже в сторе.
 *
 * Проверяется поведение: модуль реально грузится и отдаёт компонент, а
 * предзагрузка не бросает ошибку (это оптимизация, а не условие работы).
 */
describe('загрузчик чанка карточек задач', () => {
  it('модуль карточки загружается и отдаёт компонент', async () => {
    const mod = await loadSwipeableTaskCard();
    expect(typeof mod.default).toBe('function');
  });

  it('предзагрузка резолвится без ошибки', async () => {
    await expect(preloadSwipeableTaskCard()).resolves.toBeUndefined();
  });

  it('повторная предзагрузка не бросает ошибку (чанк уже прогрет)', async () => {
    await preloadSwipeableTaskCard();
    await expect(preloadSwipeableTaskCard()).resolves.toBeUndefined();
  });
});
