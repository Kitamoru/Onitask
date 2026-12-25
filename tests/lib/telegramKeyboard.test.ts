import { afterEach, describe, expect, it, vi } from 'vitest';
import { dismissKeyboard, dismissKeyboardThen } from '../../src/lib/telegramKeyboard';

function setupEnv(opts: { viewportHeight: number; viewportStableHeight: number }) {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const previousDocument = (globalThis as { document?: unknown }).document;
  const listeners = new Map<string, () => void>();
  const tg = {
    viewportHeight: opts.viewportHeight,
    viewportStableHeight: opts.viewportStableHeight,
    hideKeyboard: vi.fn(),
    onEvent: (name: string, cb: () => void) => listeners.set(name, cb),
    offEvent: (name: string) => listeners.delete(name),
  };
  const input = { tagName: 'INPUT', blur: vi.fn() };
  (globalThis as { window?: unknown }).window = { Telegram: { WebApp: tg } };
  (globalThis as { document?: unknown }).document = { activeElement: input };
  return {
    tg,
    input,
    listeners,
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

  it('при открытой клавиатуре ждёт закрытия viewport, затем открывает задачу', () => {
    const env = setupEnv({ viewportHeight: 480, viewportStableHeight: 800 });
    try {
      const cb = vi.fn();
      dismissKeyboardThen(cb);
      expect(env.tg.hideKeyboard).toHaveBeenCalledTimes(1);
      expect(cb).not.toHaveBeenCalled();

      // Клавиатура закрылась — Telegram прислал финальный viewportHeight.
      env.tg.viewportHeight = 800;
      env.listeners.get('viewportChanged')?.();

      expect(cb).toHaveBeenCalledTimes(1);
      expect(env.listeners.has('viewportChanged')).toBe(false);
    } finally {
      env.restore();
    }
  });
});
