// План авторизации (src/lib/authBootstrap.ts) — регрессия «загрузка доски не
// начинается».
//
// ФАКТ (20.12.2026, логи Production): в документе, открытом по истории
// (navType=back_forward), POST /api/init не уходил, загрузка доски не
// начиналась (boardLoads=0), приложение висело на загрузчике. Причина: SDK не
// давал initData, а восстановление сохранённого значения срабатывало только
// если SDK УЖЕ появился.
//
// Тесты ВЫПОЛНЯЮТ код (чистую функцию решения), а не ищут текст (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import { authWaitMs, planAuthRequest, SDK_WAIT_MS_WITH_STORED_INIT } from '../../src/lib/authBootstrap';
import { SDK_WAIT_MS } from '../../src/lib/telegramSdk';

const STORED = 'stored-init-data';
const SDK = 'sdk-init-data';

describe('план авторизации', () => {
  it('обычный запуск с кэшем авторизации — сеть не нужна', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: SDK,
      storedInitData: null,
      hasCachedAuth: true,
      startParam: '',
      allowCache: true,
    });
    expect(plan.action).toBe('use-cache');
  });

  it('deep link всегда идёт в сеть, даже при кэше', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: SDK,
      storedInitData: null,
      hasCachedAuth: true,
      startParam: 'invite-abc',
      allowCache: true,
    });
    expect(plan.action).toBe('call-init');
    expect(plan.action === 'call-init' && plan.source).toBe('sdk');
  });

  it('SDK дал initData — используем его', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: SDK,
      storedInitData: null,
      hasCachedAuth: false,
      startParam: '',
      allowCache: true,
    });
    expect(plan).toEqual({ action: 'call-init', initData: SDK, source: 'sdk', waitMs: SDK_WAIT_MS });
  });

  it('SDK есть, но initData пустой — берём сохранённый (волна В4)', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: null,
      storedInitData: STORED,
      hasCachedAuth: false,
      startParam: '',
      allowCache: true,
    });
    expect(plan.action).toBe('call-init');
    expect(plan.action === 'call-init' && plan.initData).toBe(STORED);
    expect(plan.action === 'call-init' && plan.source).toBe('stored');
  });

  it('РЕГРЕСС: SDK НЕ появился, но initData сохранён — идём в /api/init, а не падаем', () => {
    // Раньше: sdk_unavailable после 5 с ожидания → /api/init не уходил → доска
    // не грузилась → приложение висело на загрузчике.
    const plan = planAuthRequest({
      sdkPresent: false,
      sdkInitData: null,
      storedInitData: STORED,
      hasCachedAuth: false,
      startParam: '',
      allowCache: true,
    });
    expect(plan.action).toBe('call-init');
    expect(plan.action === 'call-init' && plan.initData).toBe(STORED);
    expect(plan.action === 'call-init' && plan.source).toBe('stored');
  });

  it('кэш авторизации есть, SDK не появился — берём кэш, доска грузится', () => {
    const plan = planAuthRequest({
      sdkPresent: false,
      sdkInitData: null,
      storedInitData: null,
      hasCachedAuth: true,
      startParam: '',
      allowCache: true,
    });
    expect(plan.action).toBe('use-cache');
  });

  it('ни initData, ни кэша, SDK есть — not_in_twa', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: null,
      storedInitData: null,
      hasCachedAuth: false,
      startParam: '',
      allowCache: true,
    });
    expect(plan).toEqual({ action: 'fail', reason: 'not_in_twa' });
  });

  it('ни initData, ни кэша, SDK нет — sdk_unavailable', () => {
    const plan = planAuthRequest({
      sdkPresent: false,
      sdkInitData: null,
      storedInitData: null,
      hasCachedAuth: false,
      startParam: '',
      allowCache: true,
    });
    expect(plan).toEqual({ action: 'fail', reason: 'sdk_unavailable' });
  });

  it('force-обновление кэш не использует — идём в сеть', () => {
    const plan = planAuthRequest({
      sdkPresent: true,
      sdkInitData: SDK,
      storedInitData: null,
      hasCachedAuth: true,
      startParam: '',
      allowCache: false,
    });
    expect(plan.action).toBe('call-init');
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
