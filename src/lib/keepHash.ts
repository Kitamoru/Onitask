/**
 * Сохранение фрагмента Telegram (#tgWebAppData=...) при клиентском переходе.
 *
 * ЗАЧЕМ. Telegram отдаёт initData в URL-фрагменте. router.replace('/...')
 * собирает новый адрес БЕЗ фрагмента, и initData пропадает из адреса
 * навсегда. После этого ЛЮБАЯ перезагрузка документа (деплой, возврат по
 * истории, пересоздание WebView) поднимает SDK уже без initData, и
 * приложение уходит в «not_in_twa» («Откройте приложение через Telegram Web
 * App») - то есть в состояние, из которого доска не грузится вообще.
 *
 * ФАКТ (21.12.2026, логи Production): после деплоя документ получил
 * auth-outcome=not_in_twa при sdkPresent=true и hadStoredInitData=false -
 * фрагмента в адресе уже не было, и восстанавливать initData было нечем.
 *
 * Поэтому фрагмент добавляем к адресу перехода явно.
 */

/**
 * Добавить к адресу текущий фрагмент Telegram, если он ещё не указан.
 *
 * hash можно передать явно - тогда функция чистая и проверяема тестом.
 */
export function withTelegramHash(url: string, hash?: string): string {
  const h = hash ?? (typeof window !== 'undefined' ? window.location.hash || '' : '');
  if (!h) return url;
  // Фрагмент в адресе уже есть - свой не навязываем.
  if (url.indexOf('#') !== -1) return url;
  return url + h;
}