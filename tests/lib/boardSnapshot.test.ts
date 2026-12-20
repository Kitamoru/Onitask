import { describe, it, expect } from 'vitest';
import {
  BOARD_SNAPSHOT_TTL_MS,
  resolveSnapshotStorages,
  BOARD_SNAPSHOT_VERSION,
  boardSnapshotAgeMs,
  boardSnapshotKey,
  clearBoardSnapshot,
  parseBoardSnapshot,
  readBoardSnapshot,
  serializeBoardSnapshot,
  writeBoardSnapshot,
  type SnapshotStorage,
} from '../../src/lib/boardSnapshot';

/** Хранилище в памяти - поведение sessionStorage/localStorage. */
function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

/** Хранилище, которое всегда отказывает (переполненная квота). */
function failingStorage(): SnapshotStorage {
  return {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
}

const WORKSPACE = 'ws-1';

describe('снимок доски (В3)', () => {
  it('срок жизни снимка — 10 минут (замороженная доска не должна жить дольше)', () => {
    // Сторож КОНСТАНТЫ, а не поведения: остальные кейсы используют саму
    // константу и потому проходят при любом её значении. Здесь зафиксировано
    // решение от 21.12.2026: TTL 30 мин вернули к 10 мин, пока причина
    // «свежий ответ my-data не применяется» не устранена.
    expect(BOARD_SNAPSHOT_TTL_MS).toBe(600_000);
  });

  it('разбирает валидный снимок', () => {
    const json = serializeBoardSnapshot(WORKSPACE, { tasks: [{ id: 'a' }], metrics: { x: 1 } }, 1000);
    expect(json).not.toBeNull();
    const snap = parseBoardSnapshot(json, WORKSPACE, 1000);
    expect(snap).not.toBeNull();
    expect(snap?.workspaceId).toBe(WORKSPACE);
    expect(snap?.savedAt).toBe(1000);
    expect(snap?.tasks).toEqual([{ id: 'a' }]);
    expect(snap?.metrics).toEqual({ x: 1 });
  });

  it('битый JSON игнорируется', () => {
    expect(parseBoardSnapshot('{не json', WORKSPACE, 1000)).toBeNull();
  });

  it('чужая версия формата игнорируется', () => {
    const json = JSON.stringify({
      v: BOARD_SNAPSHOT_VERSION + 1,
      savedAt: 1000,
      workspaceId: WORKSPACE,
      tasks: [],
      metrics: null,
    });
    expect(parseBoardSnapshot(json, WORKSPACE, 1000)).toBeNull();
  });

  it('снимок другой доски не применяется (Д-9)', () => {
    const json = serializeBoardSnapshot('ws-other', { tasks: [], metrics: null }, 1000);
    expect(parseBoardSnapshot(json, WORKSPACE, 1000)).toBeNull();
  });

  it('просроченный снимок игнорируется, свежий - принимается', () => {
    const json = serializeBoardSnapshot(WORKSPACE, { tasks: [], metrics: null }, 1000);
    expect(parseBoardSnapshot(json, WORKSPACE, 1000 + BOARD_SNAPSHOT_TTL_MS + 1)).toBeNull();
    expect(parseBoardSnapshot(json, WORKSPACE, 1000 + BOARD_SNAPSHOT_TTL_MS - 1)).not.toBeNull();
  });

  it('снимок без карточек не принимается', () => {
    const json = JSON.stringify({
      v: BOARD_SNAPSHOT_VERSION,
      savedAt: 1000,
      workspaceId: WORKSPACE,
    });
    expect(parseBoardSnapshot(json, WORKSPACE, 1000)).toBeNull();
  });

  it('слишком большой снимок не пишется', () => {
    const huge = { tasks: new Array(5000).fill({ id: 'x', payload: 'y'.repeat(100) }), metrics: null };
    expect(serializeBoardSnapshot(WORKSPACE, huge, 1000, 1024)).toBeNull();
  });

  it('запись и чтение проходят по кругу', () => {
    const storage = fakeStorage();
    const ok = writeBoardSnapshot(
      WORKSPACE,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [storage] },
    );
    expect(ok).toBe(true);
    expect(storage.map.get(boardSnapshotKey(WORKSPACE))).toBeTruthy();
    const snap = readBoardSnapshot(WORKSPACE, { now: 1000, storages: [storage] });
    expect(snap?.tasks).toEqual([{ id: 'a' }]);
  });

  it('ошибка квоты не ломает запись (снимок просто не сохраняется)', () => {
    const ok = writeBoardSnapshot(
      WORKSPACE,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [failingStorage()] },
    );
    expect(ok).toBe(false);
  });

  it('снимок читается из второго хранилища, если первое пусто', () => {
    // Ровно этот случай решает исходную жалобу: Telegram уничтожает WebView
    // между открытиями, sessionStorage умирает, localStorage - нет.
    const session = fakeStorage();
    const local = fakeStorage();
    writeBoardSnapshot(
      WORKSPACE,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [session, local] },
    );
    session.map.clear();
    const snap = readBoardSnapshot(WORKSPACE, { now: 1000, storages: [session, local] });
    expect(snap).not.toBeNull();
    expect(snap?.tasks).toEqual([{ id: 'a' }]);
  });

  it('снимок пишется во все хранилища', () => {
    const session = fakeStorage();
    const local = fakeStorage();
    writeBoardSnapshot(
      WORKSPACE,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [session, local] },
    );
    expect(session.map.has(boardSnapshotKey(WORKSPACE))).toBe(true);
    expect(local.map.has(boardSnapshotKey(WORKSPACE))).toBe(true);
  });

  it('просроченный снимок в хранилище не читается', () => {
    const storage = fakeStorage();
    writeBoardSnapshot(
      WORKSPACE,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [storage] },
    );
    expect(readBoardSnapshot(WORKSPACE, { now: 1000 + BOARD_SNAPSHOT_TTL_MS + 1, storages: [storage] })).toBeNull();
  });

  it('очистка снимка убирает его из всех хранилищ', () => {
    const session = fakeStorage();
    const local = fakeStorage();
    writeBoardSnapshot(WORKSPACE, { tasks: [{ id: 'a' }], metrics: null }, { now: 1000, storages: [session, local] });
    clearBoardSnapshot(WORKSPACE, [session, local]);
    expect(readBoardSnapshot(WORKSPACE, { now: 1000, storages: [session, local] })).toBeNull();
  });

  it('resolveSnapshotStorages отдаёт sessionStorage и localStorage', () => {
    // Fallback между хранилищами - основа фикса: Telegram уничтожает WebView
    // между открытиями, sessionStorage умирает, localStorage - нет.
    const g = globalThis as unknown as { window?: unknown };
    const previous = g.window;
    const session = fakeStorage();
    const local = fakeStorage();
    g.window = { sessionStorage: session, localStorage: local };
    try {
      const storages = resolveSnapshotStorages();
      expect(storages).toHaveLength(2);
      expect(storages[0]).toBe(session);
      expect(storages[1]).toBe(local);
    } finally {
      if (previous === undefined) delete g.window;
      else g.window = previous;
    }
  });

  it('недоступное хранилище не ломает resolveSnapshotStorages', () => {
    const g = globalThis as unknown as { window?: unknown };
    const previous = g.window;
    g.window = {
      get sessionStorage() {
        throw new Error('storage blocked');
      },
      get localStorage() {
        throw new Error('storage blocked');
      },
    };
    try {
      expect(resolveSnapshotStorages()).toEqual([]);
    } finally {
      if (previous === undefined) delete g.window;
      else g.window = previous;
    }
  });

  it('снимок другого пользователя не читается', () => {
    // Снимок лежит в localStorage и переживает WebView: на одном устройстве
    // может быть другой аккаунт Telegram. Чужой снимок показывать нельзя.
    const storage = fakeStorage();
    writeBoardSnapshot(
      WORKSPACE,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [storage], userId: 'user-1' },
    );
    expect(readBoardSnapshot(WORKSPACE, { now: 1000, storages: [storage], userId: 'user-1' })).not.toBeNull();
    expect(readBoardSnapshot(WORKSPACE, { now: 1000, storages: [storage], userId: 'user-2' })).toBeNull();
    expect(readBoardSnapshot(WORKSPACE, { now: 1000, storages: [storage] })).toBeNull();
  });

  it('возраст снимка считается от момента сохранения', () => {
    expect(boardSnapshotAgeMs(null)).toBeNull();
    expect(boardSnapshotAgeMs({ v: 1, savedAt: 1000, workspaceId: WORKSPACE, userId: '', tasks: [], metrics: null }, 1500)).toBe(500);
  });
});
