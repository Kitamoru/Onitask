/**
 * Сохранение initData Telegram между документами (волна В4).
 *
 * ЗАЧЕМ. Telegram отдаёт initData в URL-фрагменте (#tgWebAppData=...). Первый
 * клиентский переход приложения (корневая страница -> /flowboard) делает
 * router.replace() и УБИРАЕТ фрагмент из адреса. После этого ЛЮБАЯ
 * перезагрузка документа (например, вызванная деплоем: сторож перезагрузки
 * ведёт клиента на новую сборку) поднимает Telegram SDK уже без initData.
 *
 * ЧТО ПРОИСХОДИТ БЕЗ initData (ФАКТ, Production 20.12): документ не вызывает
 * ни /api/init, ни /api/workspaces/my-data и не рисует доску - приложение
 * уходит в ошибку «not_in_twa» («Откройте приложение через Telegram Web App»).
 * Для пользователя это и есть «заикание»: лоадер крутится, доска не появляется,
 * приходится открывать приложение заново.
 *
 * РЕШЕНИЕ. initData кладётся в sessionStorage, когда SDK его отдал, и
 * восстанавливается, если SDK пуст. Сервер принимает initData до 24 часов
 * (src/lib/telegram/validate.ts), поэтому восстановленное значение остаётся
 * валидным. Это тот же срок жизни, что и у кэша авторизации рядом.
 */

/** Ключ sessionStorage для initData. */
export const INIT_DATA_STORAGE_KEY = 'onitask:init-data';

/**
 * Кэш на время документа: sessionStorage читается не на каждом событии SDK
 * (viewportChanged и т.п. прилетают часто).
 */
let cachedInitData: string | null = null;

/** Положить initData в хранилище. Ошибка квоты - не повод ломать приложение. */
export function saveInitData(initData: string): boolean {
  if (typeof window === 'undefined' || !initData) return false;
  try {
    window.sessionStorage.setItem(INIT_DATA_STORAGE_KEY, initData);
    return true;
  } catch {
    return false;
  }
}

/** Прочитать initData из хранилища. '' - если его там нет или он недоступен. */
export function loadInitData(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(INIT_DATA_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

/** Сбросить только кэш в памяти (хранилище не трогаем). */
export function resetInitDataCache(): void {
  cachedInitData = null;
}

/** Удалить сохранённое значение из хранилища (используется в тестах). */
export function clearStoredInitData(): void {
  cachedInitData = null;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(INIT_DATA_STORAGE_KEY);
  } catch {
    /* хранилище недоступно */
  }
}

/**
 * Решить, каким initData пользоваться.
 *
 * Приоритет у значения от SDK: оно свежее. Если SDK пуст (перезагрузка
 * документа после SPA-перехода) - берём сохранённое ранее.
 */
export function resolveInitData(sdkInitData: string | null | undefined): string {
  const fromSdk = typeof sdkInitData === 'string' ? sdkInitData : '';
  if (fromSdk) {
    if (fromSdk !== cachedInitData) {
      cachedInitData = fromSdk;
      saveInitData(fromSdk);
    }
    return fromSdk;
  }
  if (cachedInitData === null) cachedInitData = loadInitData();
  return cachedInitData || '';
}


/**
 * Текущий initData для клиентских запросов к API.
 *
 * ЕДИНАЯ точка чтения для всех API-клиентов и страниц. Раньше каждый модуль
 * читал window.Telegram.WebApp.initData напрямую: после перезагрузки документа
 * (фрагмент #tgWebAppData потерян, SDK пуст) доска работала на восстановленном
 * значении, а поиск/комментарии/подзадачи получали пустую строку и сервер
 * отвечал 400 missing_init_data. Теперь все идут через один helper:
 * значение SDK (свежее) -> кэш в памяти -> sessionStorage.
 */
export function getCurrentInitData(): string {
  if (typeof window === 'undefined') return '';
  const sdkInitData = (
    window as unknown as { Telegram?: { WebApp?: { initData?: string } } }
  ).Telegram?.WebApp?.initData;
  return resolveInitData(typeof sdkInitData === 'string' ? sdkInitData : '');
}
