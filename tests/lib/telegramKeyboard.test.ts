import { afterEach, describe, expect, it, vi } from 'vitest';
import { dismissKeyboard } from '../../src/lib/telegramKeyboard';

function setupEnv(active: unknown, tg: unknown = {
  hideKeyboard: vi.fn(),
}) {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const previousDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { window?: unknown }).window = {
    innerHeight: 800,
    Telegram: { WebApp: tg },
  };
  (globalThis as { document?: unknown }).document = { activeElement: active };
  return {
    tg,
    restore() {
      if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = previousWindow;
      if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = previousDocument;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('telegramKeyboard', () => {
  it('dismissKeyboard снимает фокус с поля и вызывает hideKeyboard', () => {
    const input = { tagName: 'INPUT', blur: vi.fn() };
    const env = setupEnv(input);
    try {
      dismissKeyboard();
      expect(input.blur).toHaveBeenCalledTimes(1);
      expect((env.tg as { hideKeyboard: ReturnType<typeof vi.fn> }).hideKeyboard).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('dismissKeyboard снимает фокус с contenteditable', () => {
    const editable = { tagName: 'DIV', isContentEditable: true, blur: vi.fn() };
    const env = setupEnv(editable);
    try {
      dismissKeyboard();
      expect(editable.blur).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('не трогает фокус на кнопке, но всё равно просит Telegram скрыть клавиатуру', () => {
    const button = { tagName: 'BUTTON', blur: vi.fn() };
    const env = setupEnv(button);
    try {
      dismissKeyboard();
      expect(button.blur).not.toHaveBeenCalled();
      expect((env.tg as { hideKeyboard: ReturnType<typeof vi.fn> }).hideKeyboard).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('переживает исключение из blur/hideKeyboard', () => {
    const input = {
      tagName: 'INPUT',
      blur: vi.fn(() => {
        throw new Error('blur failed');
      }),
    };
    const env = setupEnv(input, {
      hideKeyboard: vi.fn(() => {
        throw new Error('no tg');
      }),
    });
    try {
      expect(() => dismissKeyboard()).not.toThrow();
    } finally {
      env.restore();
    }
  });

  it('работает вне Telegram (нет window.Telegram)', () => {
    const input = { tagName: 'TEXTAREA', blur: vi.fn() };
    const previousWindow = (globalThis as { window?: unknown }).window;
    const previousDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = { innerHeight: 800 };
    (globalThis as { document?: unknown }).document = { activeElement: input };
    try {
      expect(() => dismissKeyboard()).not.toThrow();
      expect(input.blur).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as { window?: unknown }).window = previousWindow;
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  });
});
