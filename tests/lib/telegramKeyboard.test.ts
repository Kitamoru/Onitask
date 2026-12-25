import { afterEach, describe, expect, it, vi } from 'vitest';
import { dismissKeyboard, dismissKeyboardThen } from '../../src/lib/telegramKeyboard';

function setupEnv(opts: {
  viewportHeight: number;
  viewportStableHeight: number;
  platform?: string;
}) {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const previousDocument = (globalThis as { document?: unknown }).document;
  const tg = {
    platform: opts.platform,
    viewportHeight: opts.viewportHeight,
    viewportStableHeight: opts.viewportStableHeight,
    hideKeyboard: vi.fn(),
  };
  const input = { tagName: 'INPUT', blur: vi.fn() };
  (globalThis as { window?: unknown }).window = {
    innerHeight: 800,
    Telegram: { WebApp: tg },
  };
  (globalThis as { document?: unknown }).document = { activeElement: input };
  return {
    tg,
    input,
    restore() {
      if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = previousWindow;
      if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = previousDocument;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('telegramKeyboard', () => {
  it('dismissKeyboard снимает фокус с поля и вызывает hideKeyboard', () => {
    const env = setupEnv({ viewportHeight: 800, viewportStableHeight: 800 });
    try {
      dismissKeyboard();
      expect(env.input.blur).toHaveBeenCalledTimes(1);
      expect(env.tg.hideKeyboard).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('без открытой клавиатуры dismissKeyboardThen вызывает callback сразу', () => {
    const env = setupEnv({ viewportHeight: 800, viewportStableHeight: 800 });
    try {
      const cb = vi.fn();
      dismissKeyboardThen(cb);
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('при открытой клавиатуре ждёт минимум закрытия и стабильный viewport', () => {
    vi.useFakeTimers();
    const env = setupEnv({ viewportHeight: 480, viewportStableHeight: 800 });
    try {
      const cb = vi.fn();
      dismissKeyboardThen(cb);
      expect(env.tg.hideKeyboard).toHaveBeenCalledTimes(1);
      expect(cb).not.toHaveBeenCalled();

      // Telegram уже отдал финальную высоту, но визуально клавиатура ещё
      // закрывается — раньше 240 мс шторка не должна открываться.
      env.tg.viewportHeight = 800;
      vi.advanceTimersByTime(200);
      expect(cb).not.toHaveBeenCalled();

      vi.advanceTimersByTime(100);
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('на мобильном фокус в поле считается открытой клавиатурой даже без разницы высот', () => {
    vi.useFakeTimers();
    const env = setupEnv({
      viewportHeight: 800,
      viewportStableHeight: 800,
      platform: 'ios',
    });
    try {
      const cb = vi.fn();
      dismissKeyboardThen(cb);
      vi.advanceTimersByTime(200);
      expect(cb).not.toHaveBeenCalled();
      vi.advanceTimersByTime(80);
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('если клиент не сообщает закрытие viewport — срабатывает верхний таймаут', () => {
    vi.useFakeTimers();
    const env = setupEnv({ viewportHeight: 480, viewportStableHeight: 800 });
    try {
      const cb = vi.fn();
      dismissKeyboardThen(cb);
      vi.advanceTimersByTime(500);
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });
});
