-- Migration: calendar event extensions for /event bot command (onitask v0.15.0)
-- Добавляет поля для ручных событий, созданных через Telegram бота:
--   telemost_link — ссылка на созвон в Яндекс Телемосте
--   participants — список участников (jsonb)
--   provider='manual' — для событий, созданных вручную (не синхронизировано из внешних календарей)

-- ════════════════════════════════════════════════════════
-- 1. Добавить колонки telemost_link и participants в calendar_events
-- ════════════════════════════════════════════════════════

ALTER TABLE public.calendar_events
  ADD COLUMN IF NOT EXISTS telemost_link text;

ALTER TABLE public.calendar_events
  ADD COLUMN IF NOT EXISTS participants jsonb;

COMMENT ON COLUMN public.calendar_events.telemost_link IS
  'Ссылка на созвон в Яндекс Телемосте (join_url). Заполняется при создании события через бота с флагом "созвон".';

COMMENT ON COLUMN public.calendar_events.participants IS
  'Список участников события в формате jsonb: [{"telegram_id": 123, "name": "Иван"}, ...].';

-- ════════════════════════════════════════════════════════
-- 2. Расширить CHECK на provider: добавить 'manual'
-- ════════════════════════════════════════════════════════

-- Удаляем старое ограничение и создаём новое с 'manual'
ALTER TABLE public.calendar_events
  DROP CONSTRAINT IF EXISTS calendar_events_provider_check;

ALTER TABLE public.calendar_events
  ADD CONSTRAINT calendar_events_provider_check
  CHECK (provider IN ('yandex', 'outlook', 'manual'));
