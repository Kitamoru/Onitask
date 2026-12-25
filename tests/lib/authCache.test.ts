import { describe, it, expect } from 'vitest';
import type { InitResponse } from '../../types/api';
import {
  AUTH_CACHE_KEY,
  AUTH_CACHE_TTL_MS,
  clearAuthCache,
  loadAuthCache,
  saveAuthCache,
  withoutOneTimeLaunch,
} from '../../src/lib/authCache';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
    removeItem: (key: string) => {
      delete data[key];
    },
  };
}

const AUTH: InitResponse = {
  worker: { id: 'w1', display_name: 'Test', workspace_id: 'ws1', role: 'owner' },
  profile_id: 'p1',
  workspaces: [{ id: 'ws1', name: 'WS', slug: 'ws', task_prefix: 'WS', role: 'owner' }],
  is_new_user: false,
  last_active_workspace_id: 'ws1',
  launch_context: {
    kind: 'calendar',
    workspace_id: 'ws1',
  },
};

describe('authCache', () => {
  it('сохраняет ответ с savedAt и без одноразового launch_context', () => {
    const storage = memoryStorage();
    expect(saveAuthCache(AUTH, { storage, now: 5_000 })).toBe(true);
    const raw = JSON.parse(storage.data[AUTH_CACHE_KEY]);
    expect(raw.savedAt).toBe(5_000);
    expect(raw.data.worker.id).toBe('w1');
    expect('launch_context' in raw.data).toBe(false);

    const loaded = loadAuthCache({ storage, now: 6_000 });
    expect(loaded?.profile_id).toBe('p1');
    expect(loaded && 'launch_context' in loaded).toBe(false);
  });

  it('убирает и launch_error (ошибка deep link относится к текущему документу)', () => {
    const stripped = withoutOneTimeLaunch({ ...AUTH, launch_error: 'task_forbidden' });
    expect('launch_context' in stripped).toBe(false);
    expect('launch_error' in stripped).toBe(false);
    expect(stripped.profile_id).toBe('p1');
  });

  it('просроченный кэш не возвращается', () => {
    const storage = memoryStorage();
    saveAuthCache(AUTH, { storage, now: 1_000 });
    expect(loadAuthCache({ storage, now: 1_000 + AUTH_CACHE_TTL_MS - 1 })).not.toBeNull();
    expect(loadAuthCache({ storage, now: 1_000 + AUTH_CACHE_TTL_MS + 1 })).toBeNull();
  });

  it('старый формат (сырой InitResponse без savedAt) считается протухшим', () => {
    const storage = memoryStorage({ [AUTH_CACHE_KEY]: JSON.stringify(AUTH) });
    expect(loadAuthCache({ storage, now: 2_000 })).toBeNull();
  });

  it('битый JSON и неполная форма не роняют приложение', () => {
    const broken = memoryStorage({ [AUTH_CACHE_KEY]: '{not-json' });
    expect(loadAuthCache({ storage: broken, now: 2_000 })).toBeNull();

    const partial = memoryStorage({
      [AUTH_CACHE_KEY]: JSON.stringify({ savedAt: 1_000, data: { profile_id: 'p1' } }),
    });
    expect(loadAuthCache({ storage: partial, now: 2_000 })).toBeNull();
  });

  it('недоступное хранилище не бросает исключение', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(saveAuthCache(AUTH, { storage: blocked })).toBe(false);
    expect(loadAuthCache({ storage: blocked })).toBeNull();
    expect(() => clearAuthCache({ storage: blocked })).not.toThrow();
  });

  it('clearAuthCache удаляет запись', () => {
    const storage = memoryStorage();
    saveAuthCache(AUTH, { storage, now: 1_000 });
    clearAuthCache({ storage });
    expect(storage.data[AUTH_CACHE_KEY]).toBeUndefined();
  });
});
