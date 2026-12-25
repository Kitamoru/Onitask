import { describe, it, expect, beforeEach } from 'vitest';
import {
  INIT_DATA_STORAGE_KEY,
  clearStoredInitData,
  getCurrentInitData,
  loadInitData,
  resetInitDataCache,
  resolveInitData,
  saveInitData,
} from '../../src/lib/telegramInitData';

/** sessionStorage в памяти + подмена окна. */
function stubWindow(storage: Record<string, string> | null, sdkInitData?: string) {
  const g = globalThis as unknown as { window?: unknown };
  const previous = g.window;
  const telegram = sdkInitData === undefined ? undefined : { WebApp: { initData: sdkInitData } };
  if (storage === null) {
    g.window = {
      get sessionStorage(): never {
        throw new Error('storage blocked');
      },
      ...(telegram ? { Telegram: telegram } : {}),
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
      ...(telegram ? { Telegram: telegram } : {}),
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

describe('getCurrentInitData для всех API-клиентов', () => {
  beforeEach(() => {
    resetInitDataCache();
    clearStoredInitData();
  });

  it('SDK пуст после перезагрузки документа — возвращается сохранённый initData', () => {
    const storage: Record<string, string> = { [INIT_DATA_STORAGE_KEY]: 'tgAuth=saved' };
    const w = stubWindow(storage, '');
    try {
      expect(getCurrentInitData()).toBe('tgAuth=saved');
    } finally {
      w.restore();
    }
  });

  it('SDK дал значение — оно возвращается и сохраняется для следующего документа', () => {
    const storage: Record<string, string> = {};
    const w = stubWindow(storage, 'tgAuth=fresh');
    try {
      expect(getCurrentInitData()).toBe('tgAuth=fresh');
      expect(storage[INIT_DATA_STORAGE_KEY]).toBe('tgAuth=fresh');
    } finally {
      w.restore();
    }
  });

  it('нет SDK и нет сохранённого — пустая строка, без исключения', () => {
    const storage: Record<string, string> = {};
    const w = stubWindow(storage);
    try {
      expect(getCurrentInitData()).toBe('');
    } finally {
      w.restore();
    }
  });

  it('вне браузера (window нет) возвращает пустую строку', () => {
    const g = globalThis as unknown as { window?: unknown };
    const previous = g.window;
    delete g.window;
    try {
      expect(getCurrentInitData()).toBe('');
    } finally {
      if (previous !== undefined) g.window = previous;
    }
  });
});
