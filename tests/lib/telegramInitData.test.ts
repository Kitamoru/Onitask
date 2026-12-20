import { describe, it, expect, beforeEach } from 'vitest';
import {
  INIT_DATA_STORAGE_KEY,
  clearStoredInitData,
  loadInitData,
  resetInitDataCache,
  resolveInitData,
  saveInitData,
} from '../../src/lib/telegramInitData';

/** sessionStorage в памяти + подмена окна. */
function stubWindow(storage: Record<string, string> | null) {
  const g = globalThis as unknown as { window?: unknown };
  const previous = g.window;
  if (storage === null) {
    g.window = {
      get sessionStorage(): never {
        throw new Error('storage blocked');
      },
    };
  } else {
    g.window = {
      sessionStorage: {
        getItem: (key: string) => storage[key] ?? null,
        setItem: (key: string, value: string) => {
          storage[key] = value;
        },
        removeItem: (key: string) => {
          delete storage[key];
        },
      },
    };
  }
  return {
    restore() {
      if (previous === undefined) delete g.window;
      else g.window = previous;
    },
  };
}

describe('initData Telegram между документами (В4)', () => {
  beforeEach(() => {
    resetInitDataCache();
    clearStoredInitData();
  });

  it('значение от SDK сохраняется в sessionStorage', () => {
    const storage: Record<string, string> = {};
    const w = stubWindow(storage);
    try {
      expect(resolveInitData('tgAuth=abc')).toBe('tgAuth=abc');
      expect(storage[INIT_DATA_STORAGE_KEY]).toBe('tgAuth=abc');
    } finally {
      w.restore();
    }
  });

  it('после перезагрузки (SDK пуст) берётся сохранённое значение', () => {
    // Сценарий: документ перезагрузился, Telegram SDK не дал initData
    // (фрагмент #tgWebAppData убран SPA-переходом). Без восстановления
    // приложение уходило в «not_in_twa» и доска не грузилась.
    const storage: Record<string, string> = { [INIT_DATA_STORAGE_KEY]: 'tgAuth=saved' };
    const w = stubWindow(storage);
    try {
      expect(resolveInitData('')).toBe('tgAuth=saved');
    } finally {
      w.restore();
    }
  });

  it('пусто, если сохранять было нечего', () => {
    const w = stubWindow({});
    try {
      expect(resolveInitData('')).toBe('');
      expect(resolveInitData(null)).toBe('');
      expect(resolveInitData(undefined)).toBe('');
    } finally {
      w.restore();
    }
  });

  it('значение от SDK имеет приоритет над сохранённым', () => {
    const storage: Record<string, string> = { [INIT_DATA_STORAGE_KEY]: 'tgAuth=old' };
    const w = stubWindow(storage);
    try {
      expect(resolveInitData('tgAuth=new')).toBe('tgAuth=new');
      expect(storage[INIT_DATA_STORAGE_KEY]).toBe('tgAuth=new');
    } finally {
      w.restore();
    }
  });

  it('недоступное хранилище не ломает восстановление', () => {
    const w = stubWindow(null);
    try {
      expect(() => resolveInitData('tgAuth=abc')).not.toThrow();
      expect(resolveInitData('tgAuth=abc')).toBe('tgAuth=abc');
      expect(loadInitData()).toBe('');
      expect(saveInitData('x')).toBe(false);
    } finally {
      w.restore();
    }
  });

  it('сохранённое значение переживает сброс кэша в памяти', () => {
    const storage: Record<string, string> = {};
    const w = stubWindow(storage);
    try {
      saveInitData('tgAuth=abc');
      resetInitDataCache();
      expect(loadInitData()).toBe('tgAuth=abc');
      expect(resolveInitData('')).toBe('tgAuth=abc');
    } finally {
      w.restore();
    }
  });
});
