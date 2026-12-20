import { describe, it, expect } from 'vitest';
import {
  BOARD_SNAPSHOT_TTL_MS,
  boardSnapshotKey,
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

/** Хранилище с переполненной квотой: setItem всегда падает. */
function quotaFullStorage(): SnapshotStorage {
  return {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
}

const WS_A = 'ws-a';
const WS_B = 'ws-b';

/**
 * Дополнение к tests/lib/boardSnapshot.test.ts: проверки на уровне ХРАНИЛИЩА
 * (а не только парсера) - то, как снимок реально читается в DataContext.
 */
describe('снимок доски: хранилище и изоляция по доске', () => {
  it('снимок доски A не читается для доски B (изоляция на уровне хранилища)', () => {
    const storage = fakeStorage();
    writeBoardSnapshot(WS_A, { tasks: [{ id: 'a1' }], metrics: null }, { now: 1000, storages: [storage] });
    // В хранилище лежит снимок A под ключом A.
    expect(storage.map.has(boardSnapshotKey(WS_A))).toBe(true);
    // Для доски B ключ другой - и даже при подмене содержимого ключа
    // workspaceId внутри снимка не совпадёт.
    expect(readBoardSnapshot(WS_B, { now: 1000, storages: [storage] })).toBeNull();
    storage.map.set(boardSnapshotKey(WS_B), storage.map.get(boardSnapshotKey(WS_A))!);
    expect(readBoardSnapshot(WS_B, { now: 1000, storages: [storage] })).toBeNull();
  });

  it('приоритет отдаётся первому хранилищу с валидным снимком', () => {
    const session = fakeStorage();
    const local = fakeStorage();
    writeBoardSnapshot(WS_A, { tasks: [{ id: 'from-session' }], metrics: null }, { now: 1000, storages: [session] });
    writeBoardSnapshot(WS_A, { tasks: [{ id: 'from-local' }], metrics: null }, { now: 900, storages: [local] });
    const snap = readBoardSnapshot(WS_A, { now: 1000, storages: [session, local] });
    expect(snap?.tasks).toEqual([{ id: 'from-session' }]);
  });

  it('битая запись в первом хранилище не мешает чтению из второго', () => {
    const session = fakeStorage();
    const local = fakeStorage();
    session.map.set(boardSnapshotKey(WS_A), '{не json');
    writeBoardSnapshot(WS_A, { tasks: [{ id: 'ok' }], metrics: null }, { now: 1000, storages: [local] });
    const snap = readBoardSnapshot(WS_A, { now: 1000, storages: [session, local] });
    expect(snap?.tasks).toEqual([{ id: 'ok' }]);
  });

  it('переполненная квота одного хранилища не мешает записи в другое', () => {
    const session = quotaFullStorage();
    const local = fakeStorage();
    const ok = writeBoardSnapshot(
      WS_A,
      { tasks: [{ id: 'a' }], metrics: null },
      { now: 1000, storages: [session, local] },
    );
    // Хотя sessionStorage и упал, резерв (localStorage) записан - снимок не потерян.
    expect(ok).toBe(true);
    expect(local.map.has(boardSnapshotKey(WS_A))).toBe(true);
  });

  it('TTL ровно 10 мин ещё принимается, 10 мин + 1 мс - нет', () => {
    const json = serializeBoardSnapshot(WS_A, { tasks: [], metrics: null }, 1000);
    expect(parseBoardSnapshot(json, WS_A, 1000 + BOARD_SNAPSHOT_TTL_MS)).not.toBeNull();
    expect(parseBoardSnapshot(json, WS_A, 1000 + BOARD_SNAPSHOT_TTL_MS + 1)).toBeNull();
  });

  it('лимит размера считается в байтах UTF-8 (кириллица)', () => {
    // Правка находки P2-2 ревью: лимит - это БАЙТЫ на диске, а не символы.
    // Кириллица - 2 байта на символ, поэтому «лимит 1000 байт» не должен
    // пропускать payload, который в UTF-8 занимает больше 1000 байт.
    const json = serializeBoardSnapshot(
      WS_A,
      { tasks: [{ id: 'a', title: 'я'.repeat(500) }], metrics: null },
      1000,
      1000,
    );
    expect(json).toBeNull();
  });

  it('payload в пределах лимита байтов проходит', () => {
    const json = serializeBoardSnapshot(
      WS_A,
      { tasks: [{ id: 'a', title: 'я'.repeat(100) }], metrics: null },
      1000,
      1000,
    );
    expect(json).not.toBeNull();
  });
});
