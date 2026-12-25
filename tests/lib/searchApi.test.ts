import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSemanticSearchCache,
  searchTasksLexical,
  searchTasksSemantic,
} from '@/lib/api/search';
import { INIT_DATA_STORAGE_KEY, resetInitDataCache } from '@/lib/telegramInitData';

/**
 * Клиентский кеш смыслового канала.
 *
 * Критерий ONIT-105-SUB-4 «повторный запрос без внешнего вызова» проверяется
 * здесь по РЕАЛЬНОМУ вызову, а не по тексту: счётчик fetch растёт только на
 * первом запросе.
 */

const fetchMock = vi.fn();

beforeEach(() => {
  resetInitDataCache();
  clearSemanticSearchCache();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, data: { items: [] } }),
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('searchTasksSemantic', () => {
  it('повторный запрос не доходит до сети', async () => {
    await searchTasksSemantic({ scope: 'all', query: 'поиск задач' });
    await searchTasksSemantic({ scope: 'all', query: 'поиск задач' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('другой запрос и другой скоуп — снова запрос', async () => {
    await searchTasksSemantic({ scope: 'all', query: 'поиск задач' });
    await searchTasksSemantic({ scope: 'all', query: 'миграция базы' });
    await searchTasksSemantic({ scope: 'workspace', workspaceId: 'ws-1', query: 'поиск задач' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('пробелы в запросе не обходят кеш', async () => {
    await searchTasksSemantic({ scope: 'all', query: 'поиск   задач' });
    await searchTasksSemantic({ scope: 'all', query: ' поиск задач ' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('searchTasksLexical', () => {
  it('лексика не кешируется: каждый вызов идёт в сеть', async () => {
    await searchTasksLexical({ scope: 'all', query: 'поиск задач' });
    await searchTasksLexical({ scope: 'all', query: 'поиск задач' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ошибка ответа не выдаётся за пустой результат', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'not_a_member' }),
    });

    await expect(searchTasksLexical({ scope: 'all', query: 'x' })).rejects.toThrow(
      'not_a_member',
    );
  });

  it('неполные элементы выдачи отбрасываются, а не роняют рендер', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          items: [
            {
              id: 't-1',
              workspace_id: 'ws-1',
              title: null,
              task_number: 'not-a-number',
              column: null,
              prefix: null,
            },
            { title: 'без id' },
            null,
          ],
        },
      }),
    });

    const hits = await searchTasksLexical({ scope: 'all', query: 'tool' });

    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      id: 't-1',
      workspace_id: 'ws-1',
      title: '',
      task_number: null,
      prefix: null,
    });
  });

  it('SDK пуст после перезагрузки — поиск шлёт сохранённый initData, а не пустую строку', async () => {
    const storage: Record<string, string> = { [INIT_DATA_STORAGE_KEY]: 'tgAuth=saved' };
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => storage[key] ?? null,
        setItem: (key: string, value: string) => {
          storage[key] = value;
        },
        removeItem: (key: string) => {
          delete storage[key];
        },
      },
      Telegram: { WebApp: { initData: '' } },
    });

    await searchTasksLexical({ scope: 'workspace', workspaceId: 'ws-1', query: 'поиск' });

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((request.headers as Record<string, string>)['x-init-data']).toBe('tgAuth=saved');
    expect(JSON.parse(String(request.body)).init_data).toBe('tgAuth=saved');
  });
});
