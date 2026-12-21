// Стартовые вызовы Telegram SDK — один раз на документ.
//
// ФАКТ (логи Production 21.12.2026): пять экземпляров useTelegramAuth()
// вызывали ready/expand/requestFullscreen, и каждый запрос полноэкранного
// режима падал (fullscreenFailed), потому что режим уже был включён.
//
// Тест ВЫПОЛНЯЕТ код (AGENTS.md §5).
import { beforeEach, describe, expect, it } from 'vitest';
import {
  SDK_FULLSCREEN_REQUEST_ENABLED,
  initTelegramSdkOnce,
  resetTelegramSdkInit,
  telegramSdkInitialized,
} from '@/lib/telegramSdkInit';

interface FakeSdk {
  ready: number;
  expand: number;
  requestFullscreen: number;
  isFullscreen?: boolean;
  failReady?: boolean;
}

function createSdk(overrides: Partial<FakeSdk> = {}) {
  const calls: FakeSdk = { ready: 0, expand: 0, requestFullscreen: 0, ...overrides };
  const tg = {
    isFullscreen: calls.isFullscreen ?? false,
    ready: () => {
      calls.ready += 1;
      if (calls.failReady) throw new Error('unsupported');
    },
    expand: () => {
      calls.expand += 1;
    },
    requestFullscreen: () => {
      calls.requestFullscreen += 1;
    },
  };
  return { tg, calls };
}

describe('стартовые вызовы Telegram SDK', () => {
  beforeEach(() => {
    resetTelegramSdkInit();
  });

  it('первый вызов выполняет ready + expand + полноэкранный режим', () => {
    const { tg, calls } = createSdk();

    expect(initTelegramSdkOnce(tg)).toBe(true);
    expect(calls.ready).toBe(1);
    expect(calls.expand).toBe(1);
    // Зависит от флага: пока идёт диагностика (21.12.2026), полноэкранный режим
    // не запрашивается. Тест остаётся верным при любом значении флага.
    expect(calls.requestFullscreen).toBe(SDK_FULLSCREEN_REQUEST_ENABLED ? 1 : 0);
  });

  it('второй вызов в том же документе ничего не делает', () => {
    const first = createSdk();
    const second = createSdk();

    initTelegramSdkOnce(first.tg);
    expect(initTelegramSdkOnce(second.tg)).toBe(false);

    expect(second.calls.ready).toBe(0);
    expect(second.calls.expand).toBe(0);
    expect(second.calls.requestFullscreen).toBe(0);
  });

  it('полноэкранный режим уже включён — повторно не просим', () => {
    const { tg, calls } = createSdk({ isFullscreen: true });

    initTelegramSdkOnce(tg);

    expect(calls.ready).toBe(1);
    expect(calls.expand).toBe(1);
    expect(calls.requestFullscreen).toBe(0);
  });

  it('клиент без requestFullscreen не ломает инициализацию', () => {
    const calls = { ready: 0, expand: 0 };
    const tg = {
      ready: () => {
        calls.ready += 1;
      },
      expand: () => {
        calls.expand += 1;
      },
    };

    expect(initTelegramSdkOnce(tg)).toBe(true);
    expect(calls.ready).toBe(1);
    expect(calls.expand).toBe(1);
  });

  it('исключение в ready() не мешает остальным вызовам', () => {
    const { tg, calls } = createSdk({ failReady: true });

    expect(initTelegramSdkOnce(tg)).toBe(true);
    expect(calls.expand).toBe(1);
    expect(calls.requestFullscreen).toBe(SDK_FULLSCREEN_REQUEST_ENABLED ? 1 : 0);
  });

  it('без SDK вызов безопасен и не помечает документ инициализированным', () => {
    expect(initTelegramSdkOnce(null)).toBe(false);
    expect(initTelegramSdkOnce(undefined)).toBe(false);
    expect(telegramSdkInitialized()).toBe(false);
  });
});
