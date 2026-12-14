/**
 * Готовность initData Telegram.
 *
 * Зачем отдельный модуль: initData приходит из SDK Telegram (эффект в хуке
 * useTelegramAuth), а данные доски грузит auth-эффект по authData. Это две
 * независимые ветки React, и auth-ответ (особенно из кэша sessionStorage)
 * приходит раньше initData. Раньше loadBoardsData в этом случае молча
 * выходил: доска оставалась пустой навсегда — без задач, коллег, агентов и
 * спринта (видны только заголовки), и повторной попытки не было.
 *
 * Теперь загрузка ЖДЁТ initData вместо отказа.
 */

/** Сколько ждём initData, прежде чем признать доску без данных. */
export const INIT_DATA_WAIT_MS = 10_000;

export interface InitDataGate {
  /** Текущее значение; пустая строка — initData ещё не пришёл. */
  current(): string;
  /** Сообщить новое значение и разбудить ожидающих. */
  set(value: string): void;
  /**
   * Дождаться initData. Возвращает пустую строку по таймауту —
   * значит, Telegram SDK не отдал initData и грузить доску нечем.
   */
  wait(timeoutMs?: number): Promise<string>;
}

export function createInitDataGate(): InitDataGate {
  let value = '';
  const waiters = new Set<(value: string) => void>();

  return {
    current: () => value,
    set(next: string) {
      value = next;
      if (!next) return;
      for (const resolve of Array.from(waiters)) resolve(next);
      waiters.clear();
    },
    wait(timeoutMs: number = INIT_DATA_WAIT_MS): Promise<string> {
      if (value) return Promise.resolve(value);
      return new Promise<string>((resolve) => {
        const onValue = (next: string) => {
          clearTimeout(timer);
          resolve(next);
        };
        const timer = setTimeout(() => {
          waiters.delete(onValue);
          resolve('');
        }, timeoutMs);
        waiters.add(onValue);
      });
    },
  };
}
