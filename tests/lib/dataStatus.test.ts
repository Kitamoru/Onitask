import { describe, expect, it } from 'vitest';
import { deriveDataStatus } from '../../src/lib/dataStatus';

describe('deriveDataStatus', () => {
  const ready = {
    firstLoadDone: true,
    isSwitchingWorkspace: false,
    hasMetrics: true,
    dataError: null,
    pendingLoads: 0,
  };

  it('ready / refreshing', () => {
    expect(deriveDataStatus(ready)).toBe('ready');
    expect(deriveDataStatus({ ...ready, pendingLoads: 1 })).toBe('refreshing');
  });

  it('первая загрузка и смена непрогретой доски — loading', () => {
    expect(deriveDataStatus({ ...ready, firstLoadDone: false, hasMetrics: false })).toBe('loading');
    expect(deriveDataStatus({ ...ready, isSwitchingWorkspace: true })).toBe('loading');
  });

  it('error только когда показать нечего', () => {
    expect(deriveDataStatus({ ...ready, firstLoadDone: false, hasMetrics: false, dataError: 'x' })).toBe('error');
    expect(deriveDataStatus({ ...ready, hasMetrics: false, dataError: 'x' })).toBe('error');
  });

  it('сбой фонового обновления при наличии данных — НЕ error', () => {
    expect(deriveDataStatus({ ...ready, dataError: 'timeout', pendingLoads: 0 })).toBe('ready');
    expect(deriveDataStatus({ ...ready, dataError: 'timeout', pendingLoads: 1 })).toBe('refreshing');
  });

  it('доска с задачами, но без метрик: ошибка не закрывает доску', () => {
    expect(
      deriveDataStatus({ ...ready, hasMetrics: false, hasTasks: true, dataError: 'board_unavailable' }),
    ).toBe('ready');
  });

  it('ни задач, ни метрик — экран ошибки', () => {
    expect(
      deriveDataStatus({ ...ready, hasMetrics: false, hasTasks: false, dataError: 'board_unavailable' }),
    ).toBe('error');
  });

  it('во время смены доски старая ошибка не перекрывает загрузку', () => {
    expect(deriveDataStatus({ ...ready, hasMetrics: false, dataError: 'old', isSwitchingWorkspace: true })).toBe('loading');
  });
});
