-- 153_calendar_connections_discovery_cache.sql
-- Кэш целевого календаря CalDAV.
--
-- Зачем: создание и удаление события каждый раз проходили полный discovery
-- (корень → principal → home set → список коллекций) — три-четыре запроса к
-- Яндексу до первой полезной операции. Путь коллекции у аккаунта меняется
-- редко, поэтому его достаточно узнать один раз и переиспользовать.
--
-- Кэш — это подсказка, а не источник правды:
--   • при 403/404/405/410 на кэшированном календаре Edge Function повторяет
--     discovery и перезаписывает колонки;
--   • caldav_discovery_at позволяет считать кэш устаревшим (TTL в коде) и
--     не полагаться на него вечно;
--   • пароль приложения здесь не хранится — только путь и отображаемое имя.
--
-- Колонки nullable: у подключений без CalDAV-пароля кэша нет.

ALTER TABLE public.calendar_connections
  ADD COLUMN IF NOT EXISTS caldav_calendar_href text,
  ADD COLUMN IF NOT EXISTS caldav_calendar_name text,
  ADD COLUMN IF NOT EXISTS caldav_discovery_at timestamptz;

COMMENT ON COLUMN public.calendar_connections.caldav_calendar_href IS
  'Путь коллекции целевого календаря (например /calendars/user/events-123/). Кэш discovery; при ошибке перезаписывается.';

COMMENT ON COLUMN public.calendar_connections.caldav_calendar_name IS
  'Отображаемое имя целевого календаря — для карточки подтверждения.';

COMMENT ON COLUMN public.calendar_connections.caldav_discovery_at IS
  'Когда discovery отработал последний раз; по нему кэш считается устаревшим.';
