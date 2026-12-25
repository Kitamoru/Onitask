import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetTelegramViewport,
  getFullViewportHeight,
  getTelegramViewportSnapshot,
  subscribeTelegramViewport,
  updateTelegramViewport,
} from '../../src/lib/telegramViewport';

afterEach(() => {
  __resetTelegramViewport();
});

describe('telegramViewport', () => {
  it('обновляет публичный snapshot и уведомляет подписчиков при изменении высот', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTelegramViewport(listener);
    updateTelegramViewport({
      viewportHeight: 800,
      viewportStableHeight: 800,
      width: 390,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getTelegramViewportSnapshot()).toEqual({
      viewportHeight: 800,
      viewportStableHeight: 800,
    });
    unsubscribe();
  });

  it('не уведомляет подписчиков, если высоты не изменились', () => {
    const listener = vi.fn();
    subscribeTelegramViewport(listener);
    updateTelegramViewport({ viewportHeight: 800, viewportStableHeight: 800, width: 390 });
    updateTelegramViewport({ viewportHeight: 800, viewportStableHeight: 800, width: 390 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('запоминает полную высоту до открытия клавиатуры и не уменьшает её при клавиатуре', () => {
    updateTelegramViewport({ viewportHeight: 800, viewportStableHeight: 800, width: 390 });
    expect(getFullViewportHeight()).toBe(800);

    // Клавиатура открылась: даже если клиент прислал уменьшенными обе высоты,
    // полная высота остаётся прежней.
    updateTelegramViewport({ viewportHeight: 480, viewportStableHeight: 480, width: 390 });
    expect(getFullViewportHeight()).toBe(800);
    expect(getTelegramViewportSnapshot()).toEqual({
      viewportHeight: 480,
      viewportStableHeight: 480,
    });
  });

  it('при повороте экрана (смена ширины) сбрасывает максимум под новую ориентацию', () => {
    updateTelegramViewport({ viewportHeight: 800, viewportStableHeight: 800, width: 390 });
    updateTelegramViewport({ viewportHeight: 500, viewportStableHeight: 500, width: 844 });
    expect(getFullViewportHeight()).toBe(500);

    updateTelegramViewport({ viewportHeight: 844, viewportStableHeight: 844, width: 844 });
    expect(getFullViewportHeight()).toBe(844);
  });

  it('игнорирует нулевые и нечисловые значения вместо порчи полной высоты', () => {
    updateTelegramViewport({ viewportHeight: 800, viewportStableHeight: 800, width: 390 });
    updateTelegramViewport({
      viewportHeight: Number.NaN,
      viewportStableHeight: 0,
      width: 390,
    });
    expect(getFullViewportHeight()).toBe(800);
    expect(getTelegramViewportSnapshot()).toEqual({
      viewportHeight: 0,
      viewportStableHeight: 0,
    });
  });
});
