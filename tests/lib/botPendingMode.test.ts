// Тесты режима ожидания бота — один ожидающий режим на чат.
//
// Регрессия, которую ловит этот файл:
//   /event и /task ставили РАЗНЫЕ маркеры в одну таблицу bot_task_drafts.
//   Описание события подхватывалось как черновик задачи, и бот предлагал
//   «Выберите доску». Теперь маркер один, и в нём записано, что именно
//   бот ждёт.
//
// Мок: pendingMode создаёт Supabase-клиент на уровне модуля.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockInsert = vi.hoisted(() => vi.fn<any[], any>());
const mockDelete = vi.hoisted(() => vi.fn<any[], any>());
const mockSelect = vi.hoisted(() => vi.fn<any[], any>());

/**
 * Мок query-builder'а supabase-js.
 *
 * delete()/select() возвращают цепочку фильтров, а результат появляется
 * только на await — как у настоящего клиента.
 */
function makeQuery(result: { data?: unknown; error?: unknown }) {
  const promise = Promise.resolve({
    data: result.data ?? [],
    error: result.error ?? null,
  });
  const builder: any = {
    eq: () => builder,
    in: () => builder,
    gt: () => builder,
    order: () => builder,
    limit: () => builder,
    then: (resolve: any, reject: any) => promise.then(resolve, reject),
  };
  return builder;
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      insert: (...args: any[]) => mockInsert(...args),
      delete: (...args: any[]) => mockDelete(...args),
      select: (...args: any[]) => mockSelect(...args),
    }),
  }),
}));

import {
  setPendingMode,
  clearPendingMode,
  getPendingMode,
  PENDING_TASK_TITLE,
  PENDING_EVENT_TITLE,
} from '../../src/lib/bot/pendingMode';

beforeEach(() => {
  vi.clearAllMocks();
  mockInsert.mockReturnValue({ error: null });
  mockDelete.mockImplementation(() => makeQuery({}));
  mockSelect.mockImplementation(() => makeQuery({ data: [] }));
});

describe('pendingMode: один ожидающий режим на чат', () => {
  it('маркер события пишется с source=pending и своим заголовком', async () => {
    await setPendingMode(42, 'profile-uuid', 'event');

    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 42,
        user_id: 'profile-uuid',
        title: PENDING_EVENT_TITLE,
        source: 'pending',
      })
    );
  });

  it('маркер задачи пишется с source=pending и своим заголовком', async () => {
    await setPendingMode(42, 'profile-uuid', 'task');

    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({ title: PENDING_TASK_TITLE, source: 'pending' })
    );
  });

  it('смена режима сначала снимает прежний маркер', async () => {
    // Иначе в чате оказываются два маркера, и сообщение уходит не туда.
    await setPendingMode(42, 'profile-uuid', 'event');

    expect(mockDelete).toHaveBeenCalled();
  });

  it('getPendingMode отличает событие от задачи', async () => {
    mockSelect.mockImplementation(() => makeQuery({ data: [{ title: PENDING_EVENT_TITLE }] }));
    expect(await getPendingMode(42)).toBe('event');

    mockSelect.mockImplementation(() => makeQuery({ data: [{ title: PENDING_TASK_TITLE }] }));
    expect(await getPendingMode(42)).toBe('task');
  });

  it('нет маркера → null', async () => {
    expect(await getPendingMode(42)).toBeNull();
  });

  it('ошибка чтения → null, а не исключение', async () => {
    mockSelect.mockImplementation(() => makeQuery({ data: null, error: { message: 'boom' } }));
    expect(await getPendingMode(42)).toBeNull();
  });

  it('clearPendingMode снимает оба режима разом', async () => {
    await clearPendingMode(42);

    // Один DELETE с обоими заголовками: иначе старый маркер задачи пережил бы
    // переключение на событие.
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });
});
