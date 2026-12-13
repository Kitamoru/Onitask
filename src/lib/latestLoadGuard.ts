export interface LatestLoadGuard {
  begin: () => number;
  isCurrent: (generation: number) => boolean;
  /**
   * Начать загрузку, отменив предыдущую (если она ещё в полёте).
   * Возвращает поколение и контроллер отмены.
   */
  beginWithAbort: () => { generation: number; controller: AbortController };
  /** Снять контроллер завершённой загрузки (только если она текущая). */
  finish: (generation: number, controller: AbortController) => void;
}

/**
 * Таймаут загрузки данных доски.
 *
 * Endpoint my-data тянет одиннадцать параллельных запросов к Postgres и ещё
 * три последовательных (история колонок, статусы людей, ожидание агента) —
 * на холодной базе это не десять секунд. Прежний таймаут в 10 с обрывал
 * живую загрузку: доска показывала экран ошибки, задачи не появлялись.
 */
export const BOARDS_DATA_TIMEOUT_MS = 30_000;

/**
 * Prevent a late workspace response from overwriting a newer workspace load.
 *
 * Плюс отмена предыдущей загрузки: доска успевает отправить my-data дважды
 * (смена воркспейса + обновление auth), и два тяжёлых запроса подряд
 * враздовали — второй отваливался по таймауту, первый всё равно дожигался
 * ответа на сервере.
 */
export function createLatestLoadGuard(): LatestLoadGuard {
  let current = 0;
  let inFlight: AbortController | null = null;

  return {
    begin: () => ++current,
    isCurrent: (generation) => generation === current,
    beginWithAbort: () => {
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      return { generation: ++current, controller };
    },
    finish: (generation, controller) => {
      if (inFlight === controller && generation === current) {
        inFlight = null;
      }
    },
  };
}
