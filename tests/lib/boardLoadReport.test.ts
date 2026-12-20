// Отчёт о результате загрузки доски (src/lib/boardLoadReport.ts).
//
// ФАКТ (21.12.2026, логи Production): сервер отдаёт 223 задачи за 78-107 мс,
// ошибок нет, но клиент рисует доску из снимка и не присылает board-fresh -
// свежий ответ my-data до экрана не доходит. Нужен точный след: applied /
// dropped / error / no-initdata.
//
// Тесты ВЫПОЛНЯЮТ код (чистую функцию отчёта), а не ищут текст (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import { buildBoardLoadReport, buildBoardStaleReport } from '../../src/lib/boardLoadReport';

const WS = 'ws-1';

describe('отчёт о загрузке доски', () => {
  it('applied: ответ применён, снимок был на экране и перезаписан', () => {
    const report = buildBoardLoadReport({
      outcome: 'applied',
      workspaceId: WS,
      activeWorkspaceId: WS,
      partial: true,
      taskCount: 223,
      snapshotOnScreen: true,
      snapshotWritten: true,
    });
    expect(report.reason).toBe('board-load-end');
    expect(report.outcome).toBe('applied');
    expect(report.workspaceId).toBe(WS);
    expect(report.activeWorkspaceId).toBe(WS);
    expect(report.partial).toBe(true);
    expect(report.taskCount).toBe(223);
    expect(report.snapshotOnScreen).toBe(true);
    expect(report.snapshotWritten).toBe(true);
    expect(report.error).toBeNull();
  });

  it('dropped: ответ получен, но активна другая доска', () => {
    const report = buildBoardLoadReport({
      outcome: 'dropped',
      workspaceId: WS,
      activeWorkspaceId: 'ws-other',
      taskCount: 223,
    });
    expect(report.outcome).toBe('dropped');
    expect(report.activeWorkspaceId).toBe('ws-other');
    expect(report.snapshotOnScreen).toBe(false);
    expect(report.snapshotWritten).toBeNull();
  });

  it('error: текст ошибки попадает в отчёт', () => {
    const report = buildBoardLoadReport({
      outcome: 'error',
      workspaceId: WS,
      activeWorkspaceId: WS,
      snapshotOnScreen: true,
      error: 'timeout_loading_boards_data',
    });
    expect(report.outcome).toBe('error');
    expect(report.error).toBe('timeout_loading_boards_data');
    expect(report.taskCount).toBeNull();
  });

  it('no-initdata: запрос не делали, счётчики пустые', () => {
    const report = buildBoardLoadReport({ outcome: 'no-initdata' });
    expect(report.outcome).toBe('no-initdata');
    expect(report.workspaceId).toBeNull();
    expect(report.activeWorkspaceId).toBeNull();
    expect(report.partial).toBe(false);
    expect(report.taskCount).toBeNull();
    expect(report.error).toBeNull();
  });
});

describe('отчёт о замороженной доске', () => {
  it('снимок на экране, свежих данных нет - возраст и счётчики загрузки', () => {
    const report = buildBoardStaleReport({
      snapshotAgeMs: 12125,
      boardLoads: 1,
      loadsWithInitData: 1,
      tasks: 223,
    });
    expect(report.reason).toBe('board-stale');
    expect(report.snapshotAgeMs).toBe(12125);
    expect(report.boardLoads).toBe(1);
    expect(report.loadsWithInitData).toBe(1);
    expect(report.tasks).toBe(223);
  });

  it('отрицательный возраст не уходит в отчёт (часы устройства)', () => {
    const report = buildBoardStaleReport({
      snapshotAgeMs: -5,
      boardLoads: 1,
      loadsWithInitData: 1,
      tasks: 0,
    });
    expect(report.snapshotAgeMs).toBe(0);
  });
});