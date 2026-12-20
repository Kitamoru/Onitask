import { describe, expect, it, beforeEach } from 'vitest';
import {
  boardBootMetricsSnapshot,
  createBoardBootMetrics,
  noteBoardLoadAttempt,
  noteDataPaint,
  noteEmptyFrame,
  resetBoardBootMetrics,
} from '../../src/lib/bootMetrics';

describe('bootMetrics: счётчики загрузки доски в документе', () => {
  beforeEach(() => {
    resetBoardBootMetrics();
  });

  it('новый документ: счётчики пустые', () => {
    const m = boardBootMetricsSnapshot();
    expect(m.boardLoads).toBe(0);
    expect(m.emptyFrames).toBe(0);
    expect(m.firstLoadHadInitData).toBeNull();
    expect(m.loadToPaintMs).toBeNull();
  });

  it('попытка без initData запоминается как первая (гипотеза о пустом кадре)', () => {
    noteBoardLoadAttempt(false, 1000);
    const m = boardBootMetricsSnapshot();
    expect(m.boardLoads).toBe(1);
    expect(m.loadsWithInitData).toBe(0);
    expect(m.firstLoadHadInitData).toBe(false);
    expect(m.firstLoadAt).toBe(1000);
  });

  it('вторая попытка с initData не меняет флаг первой попытки', () => {
    noteBoardLoadAttempt(false, 1000);
    noteBoardLoadAttempt(true, 1200);
    const m = boardBootMetricsSnapshot();
    expect(m.boardLoads).toBe(2);
    expect(m.loadsWithInitData).toBe(1);
    expect(m.firstLoadHadInitData).toBe(false);
  });

  it('первая попытка с initData фиксируется как true', () => {
    noteBoardLoadAttempt(true, 1000);
    expect(boardBootMetricsSnapshot().firstLoadHadInitData).toBe(true);
  });

  it('пустые кадры считаются, появление данных фиксирует момент', () => {
    noteBoardLoadAttempt(false, 1000);
    noteEmptyFrame();
    noteEmptyFrame();
    noteDataPaint(1450);
    const m = boardBootMetricsSnapshot();
    expect(m.emptyFrames).toBe(2);
    expect(m.firstPaintAt).toBe(1450);
    expect(m.loadToPaintMs).toBe(450);
  });

  it('повторная отрисовка данных не меняет первый момент', () => {
    noteDataPaint(1450);
    noteDataPaint(2000);
    expect(boardBootMetricsSnapshot().firstPaintAt).toBe(1450);
  });

  it('создание счётчиков независимо от общего состояния', () => {
    noteBoardLoadAttempt(true, 1000);
    const fresh = createBoardBootMetrics();
    expect(fresh.boardLoads).toBe(0);
    expect(boardBootMetricsSnapshot().boardLoads).toBe(1);
  });
});