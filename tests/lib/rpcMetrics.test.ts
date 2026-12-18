import { beforeEach, describe, expect, it } from 'vitest';
import {
  recordBoardUnavailable,
  recordRpcCall,
  resetRpcMetrics,
  snapshotRpcMetrics,
} from '../../lib/server/rpcMetrics';

describe('rpcMetrics: счётчики RPC-бандлов', () => {
  beforeEach(() => {
    resetRpcMetrics();
  });

  it('считает вызовы, отказы и коды ошибок по функциям', () => {
    recordRpcCall('get_workspace_core', 'ok');
    recordRpcCall('get_workspace_core', 'degraded', '57014');
    recordRpcCall('get_workspace_core', 'fallback', '42501');
    recordRpcCall('get_board_counts_bundle', 'ok');

    const snapshot = snapshotRpcMetrics();

    expect(snapshot.totalCalls).toBe(4);
    expect(snapshot.fns.get_workspace_core.calls).toBe(3);
    expect(snapshot.fns.get_workspace_core.ok).toBe(1);
    expect(snapshot.fns.get_workspace_core.degraded).toBe(1);
    expect(snapshot.fns.get_workspace_core.fallback).toBe(1);
    expect(snapshot.fns.get_workspace_core.errorsByCode['57014']).toBe(1);
    expect(snapshot.fns.get_workspace_core.errorsByCode['42501']).toBe(1);
    expect(snapshot.fns.get_board_counts_bundle.ok).toBe(1);
  });

  it('считает ответы «доска недоступна» по роутам', () => {
    recordBoardUnavailable('my-data');
    recordBoardUnavailable('my-data');
    recordBoardUnavailable('board-counts');

    const snapshot = snapshotRpcMetrics();

    expect(snapshot.unavailable['my-data']).toBe(2);
    expect(snapshot.unavailable['board-counts']).toBe(1);
  });

  it('сброс обнуляет счётчики', () => {
    recordRpcCall('get_workspace_core', 'ok');
    resetRpcMetrics();
    expect(snapshotRpcMetrics().totalCalls).toBe(0);
  });
});
