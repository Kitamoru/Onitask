// План авторизации (src/lib/authBootstrap.ts).
//
// 25.12.2026 (P0): сеть — основной путь. Раньше cache-first брал старый
// InitResponse (с зашитым launch_context) на всех следующих запусках, не
// обновлял роли/доски и мог выбраться без initData. Теперь кэш — только
// запасной путь при временном сбое сети (canFallbackToCachedAuth).
//
// Тесты ВЫПОЛНЯЮТ код (чистые функции), а не ищут текст (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import {
  authWaitMs,
  canFallbackToCachedAuth,
  planAuthRequest,
  SDK_WAIT_MS_WITH_STORED_INIT,
} from '../../src/lib/authBootstrap';
import { SDK_WAIT_MS } from '../../src/lib/telegramSdk';

const STORED = 'stored-init-data';
const SDK = 'sdk-init-data';

describe('план авторизации (network-first)', () => {
  it('SDK дал initData — используем его и идём в /api/init', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: SDK,
      storedInitData: null,
    });
    expect(plan).toEqual({ action: 'call-init', initData: SDK, source: 'sdk', waitMs: SDK_WAIT_MS });
  });

  it('SDK дал initData — идём в сеть (кэш больше не выбирается раньше сети)', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: SDK,
      storedInitData: STORED,
    });
    expect(plan.action).toBe('call-init');
    expect(plan.action === 'call-init' && plan.source).toBe('sdk');
    expect(plan.action === 'call-init' && plan.initData).toBe(SDK);
  });

  it('SDK есть, но initData пустой — берём сохранённый (волна В4)', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: null,
      storedInitData: STORED,
    });
    expect(plan.action).toBe('call-init');
    expect(plan.action === 'call-init' && plan.initData).toBe(STORED);
    expect(plan.action === 'call-init' && plan.source).toBe('stored');
  });

  it('РЕГРЕСС: SDK НЕ появился, но initData сохранён — идём в /api/init, а не падаем', () => {
    const plan = planAuthRequest({
      sdkPresent: false,
      sdkInitData: null,
      storedInitData: STORED,
    });
    expect(plan.action).toBe('call-init');
    expect(plan.action === 'call-init' && plan.initData).toBe(STORED);
    expect(plan.action === 'call-init' && plan.source).toBe('stored');
  });

  it('ни initData, ни кэша не передаются — SDK есть → not_in_twa', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: null,
      storedInitData: null,
    });
    expect(plan).toEqual({ action: 'fail', reason: 'not_in_twa' });
  });

  it('ни initData, ни SDK нет → sdk_unavailable', () => {
    const plan = planAuthRequest({
      sdkPresent: false,
      sdkInitData: null,
      storedInitData: null,
    });
    expect(plan).toEqual({ action: 'fail', reason: 'sdk_unavailable' });
  });
});

describe('откат на кэш авторизации при сбое сети', () => {
  it('разрешён для обычного запуска без deep link', () => {
    expect(
      canFallbackToCachedAuth({ allowCache: true, hasCachedAuth: true, startParam: '' }),
    ).toBe(true);
  });

  it('deep link запрещает откат — приглашение/переход должен дойти до сервера', () => {
    expect(
      canFallbackToCachedAuth({ allowCache: true, hasCachedAuth: true, startParam: 'invite-abc' }),
    ).toBe(false);
  });

  it('force-обновление запрещает откат', () => {
    expect(
      canFallbackToCachedAuth({ allowCache: false, hasCachedAuth: true, startParam: '' }),
    ).toBe(false);
  });

  it('без кэша откатываться некуда', () => {
    expect(
      canFallbackToCachedAuth({ allowCache: true, hasCachedAuth: false, startParam: '' }),
    ).toBe(false);
  });
});

describe('ожидание SDK', () => {
  it('без сохранённого initData ждём как раньше (5 с)', () => {
    expect(authWaitMs(false)).toBe(SDK_WAIT_MS);
  });

  it('с сохранённым initData ждём недолго (0,8 с)', () => {
    expect(authWaitMs(true)).toBe(SDK_WAIT_MS_WITH_STORED_INIT);
    expect(SDK_WAIT_MS_WITH_STORED_INIT).toBeLessThan(SDK_WAIT_MS);
  });
});
