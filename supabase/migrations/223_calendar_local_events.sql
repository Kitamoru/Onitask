-- ============================================================================
-- 223_calendar_local_events.sql
-- onitask · Локальные события личного календаря (provider='manual').
--
-- Решение пользователя (Q1/Q2 ТР 2027-01-01): календарные тулы доступны только
-- через MCP/личный контекст владельца ключа; локальные события и напоминания
-- делаем в этом этапе (provider = 'manual', connection_id IS NULL), внешние
-- провайдеры (yandex/outlook) — только чтение.
--
-- Триггеры 149 уже планируют/снимают напоминания в enrichment_queue по
-- profile_id; для manual-событий они работают без изменений. Синк провайдеров
-- (calendar-sync) и календарный UI фильтруют/работают по своим connection_id;
-- provider='manual' не затрагивается (проверено по коду синка).
-- ============================================================================

ALTER TABLE public.calendar_events
  DROP CONSTRAINT IF EXISTS calendar_events_provider_check;

ALTER TABLE public.calendar_events
  ADD CONSTRAINT calendar_events_provider_check
  CHECK (provider IN ('yandex', 'outlook', 'manual'));

COMMENT ON CONSTRAINT calendar_events_provider_check ON public.calendar_events IS
  'Провайдер события: yandex/outlook — зеркало внешнего календаря; manual — локальное событие, созданное MCP-тулом (connection_id IS NULL, remote_event_id = local:<id>).';

CREATE INDEX IF NOT EXISTS idx_calendar_events_profile_provider_start
  ON public.calendar_events (profile_id, provider, start_at);
