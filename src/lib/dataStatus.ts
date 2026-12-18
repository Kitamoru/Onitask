/**
 * Явное состояние загрузки данных доски (вместо россыпи флагов).
 *
 *  - loading    — показать нечего (первая загрузка или смена на непрогретую доску);
 *  - refreshing — данные на экране, идёт фоновое обновление;
 *  - error      — загрузка не удалась и показать нечего (экран ошибки с повтором);
 *  - ready      — данные на экране, загрузок в полёте нет.
 *
 * Сбой фонового обновления при наличии данных — НЕ error: прежние данные
 * остаются на экране, пользователя не выбрасывает на экран ошибки.
 */
export type DataStatus = 'loading' | 'refreshing' | 'error' | 'ready';

export function deriveDataStatus(args: {
  firstLoadDone: boolean;
  isSwitchingWorkspace: boolean;
  hasMetrics: boolean;
  /** Есть ли задачи на экране: доска может быть без метрик, но с задачами. */
  hasTasks?: boolean;
  dataError: string | null;
  pendingLoads: number;
}): DataStatus {
  const { firstLoadDone, isSwitchingWorkspace, hasMetrics, hasTasks = false, dataError, pendingLoads } =
    args;
  if (isSwitchingWorkspace) return 'loading';
  // Показать нечего ⇒ экран ошибки. Задачи на экране — это кое-что показать,
  // поэтому такая доска остаётся на месте, а ошибка уходит в баннер.
  if (dataError && (!firstLoadDone || !(hasMetrics || hasTasks))) return 'error';
  if (!firstLoadDone) return 'loading';
  if (pendingLoads > 0) return 'refreshing';
  return 'ready';
}
