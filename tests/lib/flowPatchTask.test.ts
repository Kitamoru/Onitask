// ONIT-91: клиентский patchTask не маскирует 409 version_conflict под успех
// и отдаёт код/актуальную версию для refetch и повторной попытки (UC-03).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/telegramInitData', () => ({
  getCurrentInitData: vi.fn(() => 'init-data'),
}));

import { patchTask } from '@/lib/api/flow';

const fetchMock = vi.fn();

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('patchTask (ONIT-91)', () => {
  it('409 version_conflict не маскируется под успех: возвращает код и current_version', async () => {
    fetchMock.mockResolvedValue(
      response(409, {
        error: 'Версия задачи изменилась...',
        code: 'version_conflict',
        current_version: 7,
      }),
    );

    const result = await patchTask('task-1', { title: 'X', expected_version: 5 });

    expect(result).toEqual({
      task: null,
      error: 'Версия задачи изменилась...',
      code: 'version_conflict',
      current_version: 7,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/tasks/task-1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toMatchObject({
      title: 'X',
      expected_version: 5,
      init_data: 'init-data',
    });
  });

  it('409 без поля code всё равно распознаётся как version_conflict', async () => {
    fetchMock.mockResolvedValue(response(409, { error: 'Conflict' }));
    const result = await patchTask('task-1', { title: 'X', expected_version: 5 });
    expect(result).toEqual({
      task: null,
      error: 'Conflict',
      code: 'version_conflict',
    });
  });

  it('200 возвращает обновлённую задачу', async () => {
    fetchMock.mockResolvedValue(
      response(200, {
        task: {
          id: 'task-1',
          full_id: 'ONI-1',
          workspace_prefix: 'ONI',
          task_number: 1,
          title: 'Updated',
          description: '',
          tags: [],
          column: 'backlog',
          priority: 'medium',
          deadline: null,
          is_inbox: false,
          is_blocked: false,
          needs_human: false,
          assigned_to: null,
          reviewer_id: null,
          handoff_to: null,
          parent_task_id: null,
          subtask_index: null,
          handoff_notes: null,
          sprint_id: null,
          story_points: null,
          cognitive_weight: 1,
          raw_input: null,
          clarity_score: null,
          complexity: null,
          enrichment_strategy: null,
          version: 6,
          position: 0,
          source: null,
          metadata: {},
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          moved_to_column_at: null,
          created_by: 'worker-1',
        },
      }),
    );
    const result = await patchTask('task-1', { title: 'Updated', expected_version: 5 });
    expect(result.task?.id).toBe('task-1');
    expect(result.task?.version).toBe(6);
    expect(result.error).toBeUndefined();
  });

  it('500 от сервера возвращает ошибку без кода конфликта', async () => {
    fetchMock.mockResolvedValue(response(500, { error: 'boom' }));
    const result = await patchTask('task-1', { title: 'X' });
    expect(result).toEqual({ task: null, error: 'boom' });
  });

  it('сетевая ошибка возвращает task=null и текст ошибки', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const result = await patchTask('task-1', { title: 'X' });
    expect(result).toEqual({ task: null, error: 'network down' });
  });
});
