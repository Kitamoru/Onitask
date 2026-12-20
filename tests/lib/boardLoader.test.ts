import { describe, expect, it, vi } from 'vitest';
import {
  BoardLoadError,
  NoInitDataError,
  createBoardLoader,
  isTransientBoardError,
  shouldApplyBoardResult,
} from '../../src/lib/boardLoader';

function okResponse(data: unknown): Response {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) } as unknown as Response;
}
function errResponse(status: number, error: string): Response {
  return { ok: false, status, statusText: error, json: async () => ({ error }) } as unknown as Response;
}

function makeLoader(
  fetchImpl: typeof fetch,
  extra: Partial<Parameters<typeof createBoardLoader>[0]> = {},
) {
  const loader = createBoardLoader({
    getInitData: () => 'init-data',
    fetchImpl,
    retryDelayMs: 0,
    ...extra,
  });
  return { loader };
}

describe('boardLoader: прямой запрос без React Query (откат к поведению до 14.12)', () => {
  it('идёт ровно в /api/workspaces/my-data методом POST', async () => {
    const fetchImpl = vi.fn(async () => okResponse({}));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    await loader.load('ws-1', { partial: true });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect(url).toBe('/api/workspaces/my-data');
    expect(init.method).toBe('POST');
  });

  it('передаёт initData, workspace_id и partial в тело запроса', async () => {
    const fetchImpl = vi.fn(async () => okResponse({}));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    await loader.load('ws-1', { partial: true });
    await loader.load(undefined, { partial: false });

    const bodies = (fetchImpl as any).mock.calls.map((c: any) => JSON.parse(c[1].body));
    expect(bodies[0]).toEqual({ init_data: 'init-data', workspace_id: 'ws-1', partial: true });
    expect(bodies[1]).toEqual({ init_data: 'init-data' });
  });

  it('параллельные вызовы дедуплицируются: один сетевой запрос на доску', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ tasks: [{ id: 't1' }] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const [a, b] = await Promise.all([
      loader.load('ws-1', { partial: true }),
      loader.load('ws-1', { partial: true }),
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it('force: повторный вызов дожидается текущего и делает новый запрос', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ tasks: [{ id: 't1' }] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const first = loader.load('ws-1', { partial: true });
    const second = loader.load('ws-1', { partial: true, force: true });
    const [a, b] = await Promise.all([first, second]);

    // После мутации данные должны быть свежими: force не присоединяется к
    // текущему запросу, а делает свой.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(a).not.toBe(b);
  });

  it('force без параллельной загрузки - просто новый запрос', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ tasks: [{ id: 't1' }] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    await loader.load('ws-1', { partial: true });
    await loader.load('ws-1', { partial: true, force: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('последовательные вызовы идут отдельными запросами (кэша ответов нет)', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ tasks: [{ id: 't1' }] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch);

    const first = await loader.load('ws-1', { partial: true });
    const second = await loader.load('ws-1', { partial: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(first).not.toBe(second);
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
    expect(isTransientBoardError(err)).toBe(false);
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

describe('boardLoader: initData', () => {
  it('без initData — NoInitDataError и ни одного запроса', async () => {
    const fetchImpl = vi.fn();
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch, {
      getInitData: () => '',
    });

    await expect(loader.load('ws-1', { partial: true })).rejects.toBeInstanceOf(NoInitDataError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('initData читается синхронно при каждом вызове (без ожидания)', async () => {
    let current = '';
    const fetchImpl = vi.fn(async () => okResponse({ tasks: [] }));
    const { loader } = makeLoader(fetchImpl as unknown as typeof fetch, {
      getInitData: () => current,
    });

    await expect(loader.load('ws-1', { partial: true })).rejects.toBeInstanceOf(NoInitDataError);
    expect(fetchImpl).not.toHaveBeenCalled();

    // initData появился позже — следующий вызов обязан его увидеть.
    current = 'init-data-late';
    await loader.load('ws-1', { partial: true });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl as any).mock.calls[0][1].body);
    expect(body.init_data).toBe('init-data-late');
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
