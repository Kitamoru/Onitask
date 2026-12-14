import { describe, expect, it } from 'vitest';
import { createInitDataGate } from '@/lib/initDataGate';

/**
 * Регресс: доска оставалась пустой (только заголовки — без задач, коллег,
 * агентов и спринта) после маршрута «Стол → флоуборд».
 *
 * Причина: initData Telegram приходит отдельной веткой React, а auth-ответ
 * (особенно из кэша sessionStorage) — раньше. Загрузка доски в этом случае
 * отказывалась грузить (ранний выход) и больше не повторялась.
 *
 * Тест исполняет настоящий код гейта (lib/initDataGate.ts): загрузка,
 * запрошенная ДО initData, получает его и ждёт дальше.
 */
describe('createInitDataGate', () => {
  it('отдаёт initData сразу, если он уже есть', async () => {
    const gate = createInitDataGate();
    gate.set('init-data');
    expect(await gate.wait(50)).toBe('init-data');
  });

  it('ждёт initData, пришедший позже запроса доски (гонка auth против SDK)', async () => {
    const gate = createInitDataGate();
    // Загрузка доски запрошена раньше, чем SDK Telegram отдал initData.
    const pending = gate.wait(1000);
    setTimeout(() => gate.set('init-data-late'), 10);
    expect(await pending).toBe('init-data-late');
  });

  it('будит всех ожидающих одним значением', async () => {
    const gate = createInitDataGate();
    const first = gate.wait(1000);
    const second = gate.wait(1000);
    gate.set('init-data');
    expect(await first).toBe('init-data');
    expect(await second).toBe('init-data');
  });

  it('отдаёт пустую строку по таймауту — грузить доску нечем', async () => {
    const gate = createInitDataGate();
    expect(await gate.wait(10)).toBe('');
  });

  it('не теряет initData, пришедший после таймаута ожидания', async () => {
    const gate = createInitDataGate();
    expect(await gate.wait(10)).toBe('');
    gate.set('init-data');
    expect(gate.current()).toBe('init-data');
    expect(await gate.wait(10)).toBe('init-data');
  });

  it('пустое значение не будит ожидающих', async () => {
    const gate = createInitDataGate();
    const pending = gate.wait(30);
    gate.set('');
    expect(await pending).toBe('');
  });
});
