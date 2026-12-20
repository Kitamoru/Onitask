import { describe, expect, it } from 'vitest';
import {
  INIT_DATA_WAIT_TIMEOUT_MS,
  initDataWaitExpired,
  shouldStartBoardLoad,
} from '../../src/lib/boardLoadPolicy';

describe('boardLoadPolicy: правила старта загрузки доски', () => {
  it('без initData загрузку не начинаем (иначе запрос всё равно откажется)', () => {
    expect(shouldStartBoardLoad({ hasInitData: false })).toBe(false);
  });

  it('с initData загрузка начинается', () => {
    expect(shouldStartBoardLoad({ hasInitData: true })).toBe(true);
  });

  it('ожидание initData истекает только по своему таймауту', () => {
    expect(initDataWaitExpired({ waitingMs: 0 })).toBe(false);
    expect(initDataWaitExpired({ waitingMs: INIT_DATA_WAIT_TIMEOUT_MS - 1 })).toBe(false);
    expect(initDataWaitExpired({ waitingMs: INIT_DATA_WAIT_TIMEOUT_MS })).toBe(true);
    expect(initDataWaitExpired({ waitingMs: INIT_DATA_WAIT_TIMEOUT_MS + 500 })).toBe(true);
  });

  it('таймаут ожидания не связан с таймаутом загрузки (30 с живёт отдельно)', () => {
    expect(INIT_DATA_WAIT_TIMEOUT_MS).toBeLessThan(30_000);
    expect(initDataWaitExpired({ waitingMs: 15_000, timeoutMs: 60_000 })).toBe(false);
  });
});