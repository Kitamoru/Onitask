import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  BoardLoadError,
  NoInitDataError,
  boardDataQueryKey,
  createBoardLoader,
  isTransientBoardError,
  shouldApplyBoardResult,
} from '../../src/lib/boardLoader';
import { deriveDataStatus } from '../../src/lib/dataStatus';

function client() {
  return new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
}

function okResponse(data: unknown): Response {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) } as unknown as Response;
}
function errResponse(status: number, error: string): Response {
  return { ok: false, status, statusText: error, json: async () => ({ error }) } as unknown as Response;
}

function makeLoader(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createBoardLoader>[0]> = {}) {
  const queryClient = client();
  const loader = createBoardLoader({
    queryClient,
    getInitData: async () => 'init-data',
    fetchImpl,
    retryDelayMs: 0,
    ...extra,
  });
  return { loader, queryClient };
}

describe('boardLoader: один запрос на ключ', () => {
  it('параллельные вызовы по одной доске делят один запрос', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ tasks: [{ id: 't1' }] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const [a, b] = await Promise.all([
      loader.load('ws-1', { partial: true }),
      loader.load('ws-1', { partial: true }),
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it('запросы разных досок независимы: второй НЕ отменяет первый', async () => {
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      signals.push(init!.signal as AbortSignal);
      const body = JSON.parse(init!.body as string);
      await gate;
      return okResponse({ tasks: [{ id: `task-of-${body.workspace_id}` }] });
    });
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const first = loader.load('ws-1', { partial: true });
    const second = loader.load('ws-2', { partial: true });
    await new Promise((r) => setTimeout(r, 0));
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(signals).toHaveLength(2);
    expect(signals.every((s) => !s.aborted)).toBe(true);
    expect(a.tasks?.[0].id).toBe('task-of-ws-1');
    expect(b.tasks?.[0].id).toBe('task-of-ws-2');
  });

  it('передаёт initData, workspace_id и partial в тело запроса', async () => {
    const fetchImpl = vi.fn(async () => okResponse({}));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    await loader.load('ws-1', { partial: true });
    await loader.load(undefined, { partial: false });

    const bodies = fetchImpl.mock.calls.map((c: any) => JSON.parse(c[1].body));
    expect(bodies[0]).toEqual({ init_data: 'init-data', workspace_id: 'ws-1', partial: true });
    expect(bodies[1]).toEqual({ init_data: 'init-data' });
  });
});

describe('boardLoader: повторы', () => {
  it('5xx → один повтор → успех', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(errResponse(500, 'tasks_query_failed'))
      .mockResolvedValueOnce(okResponse({ tasks: [{ id: 't1' }] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const payload = await loader.load('ws-1', { partial: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(payload.tasks).toHaveLength(1);
  });

  it('обрыв сети (TypeError) повторяется один раз, затем ошибка', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    await expect(loader.load('ws-1', { partial: true })).rejects.toBeInstanceOf(TypeError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('4xx не повторяется и сохраняет код и текст ошибки сервера', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(errResponse(404, 'workspace_not_found'));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const err = await loader.load('ws-x', { partial: true }).catch((e) => e);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(BoardLoadError);
    expect(err.status).toBe(404);
    expect(err.message).toBe('workspace_not_found');
  });

  it('success:false в теле — ошибка без повтора', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: false, error: 'boom' }),
    } as unknown as Response);
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    await expect(loader.load('ws-1', { partial: true })).rejects.toThrow('boom');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('degraded-ответ (200, degraded:true) — ошибка: пустую доску не применяем', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, degraded: true, data: { tasks: [] } }),
    } as unknown as Response);
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const err = await loader.load('ws-1', { partial: true }).catch((e) => e);

    expect(err).toBeInstanceOf(BoardLoadError);
    expect(err.message).toBe('board_unavailable');
    // Временная ошибка → один повтор, затем отказ: пустых данных не отдаём.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('503 board_unavailable — временная ошибка, один повтор', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(errResponse(503, 'board_unavailable'));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const err = await loader.load('ws-1', { partial: true }).catch((e) => e);

    expect(err).toBeInstanceOf(BoardLoadError);
    expect(err.status).toBe(503);
    expect(err.message).toBe('board_unavailable');
    expect(isTransientBoardError(err)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('таймаут обрывает запрос (AbortError), повтор один', async () => {
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch, { timeoutMs: 20 });

    const err = await loader.load('ws-1', { partial: true }).catch((e) => e);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(isTransientBoardError(err)).toBe(true);
    expect((err as Error).name).toBe('AbortError');
  });
});

describe('boardLoader: initData и кэш', () => {
  it('без initData — NoInitDataError и ни одного запроса', async () => {
    const fetchImpl = vi.fn();
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch, {
      getInitData: async () => '',
    });

    await expect(loader.load('ws-1', { partial: true })).rejects.toBeInstanceOf(NoInitDataError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('peek: пусто до загрузки, после успеха отдаёт ответ, после сбоя сохраняет прежний', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okResponse({ tasks: [{ id: 'old' }] }))
      .mockResolvedValue(errResponse(400, 'bad'));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    expect(loader.peek('ws-1', true)).toBeNull();

    await loader.load('ws-1', { partial: true });
    expect(loader.peek('ws-1', true)?.payload.tasks?.[0].id).toBe('old');
    expect(loader.peek('ws-1', true)!.ageMs).toBeLessThan(1000);

    await expect(loader.load('ws-1', { partial: true })).rejects.toThrow('bad');
    // Сбой не затирает последний известный ответ.
    expect(loader.peek('ws-1', true)?.payload.tasks?.[0].id).toBe('old');
    // Другой режим/доска — отдельные ключи.
    expect(loader.peek('ws-1', false)).toBeNull();
    expect(loader.peek('ws-2', true)).toBeNull();
  });

  it('ключи кэша различают доску и режим', () => {
    expect(boardDataQueryKey('ws-1', true)).not.toEqual(boardDataQueryKey('ws-1', false));
    expect(boardDataQueryKey('ws-1', true)).not.toEqual(boardDataQueryKey('ws-2', true));
    expect(boardDataQueryKey(undefined, false)).toEqual(['board-data', 'all', 'full']);
  });
});

describe('shouldApplyBoardResult: какой ответ применять к стору', () => {
  const base = { partial: true, isLatestUnscoped: true };

  it('ответ по активной доске применяется', () => {
    expect(shouldApplyBoardResult({ ...base, workspaceId: 'ws-1', activeWorkspaceId: 'ws-1' })).toBe(true);
  });

  it('поздний ответ по прежней доске после смены — НЕ применяется', () => {
    expect(shouldApplyBoardResult({ ...base, workspaceId: 'ws-1', activeWorkspaceId: 'ws-2' })).toBe(false);
  });

  it('узкая загрузка не зависит от «поколения» других вызовов', () => {
    expect(
      shouldApplyBoardResult({
        workspaceId: 'ws-1',
        partial: true,
        activeWorkspaceId: 'ws-1',
        isLatestUnscoped: false,
      }),
    ).toBe(true);
  });

  it('полная загрузка без доски применяется только если она последняя', () => {
    const args = { workspaceId: undefined, partial: false, activeWorkspaceId: 'ws-1' };
    expect(shouldApplyBoardResult({ ...args, isLatestUnscoped: true })).toBe(true);
    expect(shouldApplyBoardResult({ ...args, isLatestUnscoped: false })).toBe(false);
  });

  it('partial без workspace (AiTaskCreator) подчиняется «последний вызов побеждает»', () => {
    const args = { workspaceId: undefined, partial: true, activeWorkspaceId: 'ws-1' };
    expect(shouldApplyBoardResult({ ...args, isLatestUnscoped: false })).toBe(false);
    expect(shouldApplyBoardResult({ ...args, isLatestUnscoped: true })).toBe(true);
  });
});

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
