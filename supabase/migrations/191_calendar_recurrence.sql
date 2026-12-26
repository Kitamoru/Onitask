-- ============================================================================
-- 191_calendar_recurrence.sql
-- onitask · Регулярные события календаря (тоггл в карточке события)
--
-- Модель: master-событие хранит правило recurrence_rule (RFC 5545, напр.
-- 'FREQ=WEEKLY') и горизонт recurrence_until (год вперёд, скользящий).
-- Вхождения — обычные строки calendar_events с recurrence_master_id = master.id,
-- синтетическим remote_event_id ('rec:<master_id>:<iso>') и теми же полями
-- (title/description/время/reminder/connection/telemost/participants).
-- Так вхождения автоматически получают напоминания через триггер 149
-- (trg_calendar_reminder_schedule), а удаление вхождения снимает его pending-
-- напоминание (trg_calendar_reminder_cancel).
--
-- Синк провайдера (calendar-sync) upsert-ит только реальные события по
-- (profile_id, provider, remote_event_id) и не трогает строки с
-- recurrence_master_id IS NOT NULL.
-- ============================================================================

ALTER TABLE public.calendar_events
  ADD COLUMN IF NOT EXISTS recurrence_rule text,
  ADD COLUMN IF NOT EXISTS recurrence_until timestamptz,
  ADD COLUMN IF NOT EXISTS recurrence_master_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'calendar_events_recurrence_master_fk'
      AND conrelid = 'public.calendar_events'::regclass
  ) THEN
    ALTER TABLE public.calendar_events
      ADD CONSTRAINT calendar_events_recurrence_master_fk
      FOREIGN KEY (recurrence_master_id)
      REFERENCES public.calendar_events(id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'calendar_events_recurrence_rule_len'
      AND conrelid = 'public.calendar_events'::regclass
  ) THEN
    ALTER TABLE public.calendar_events
      ADD CONSTRAINT calendar_events_recurrence_rule_len
      CHECK (recurrence_rule IS NULL OR char_length(recurrence_rule) <= 200);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_calendar_events_recurrence_master
  ON public.calendar_events (recurrence_master_id)
  WHERE recurrence_master_id IS NOT NULL;

-- Одно вхождение серии на конкретный start_at.
CREATE UNIQUE INDEX IF NOT EXISTS uq_calendar_events_recurrence_occurrence
  ON public.calendar_events (recurrence_master_id, start_at)
  WHERE recurrence_master_id IS NOT NULL;

COMMENT ON COLUMN public.calendar_events.recurrence_rule IS
  '191: правило повторения (RRULE без префикса: FREQ=DAILY / FREQ=WEEKLY / FREQ=WEEKLY;INTERVAL=2) у master-события серии; NULL — обычное событие.';
COMMENT ON COLUMN public.calendar_events.recurrence_until IS
  '191: до какого момента сгенерированы вхождения серии (скользящий горизонт ~1 год).';
COMMENT ON COLUMN public.calendar_events.recurrence_master_id IS
  '191: для сгенерированного вхождения — id master-события серии; NULL — обычное событие или сам master.';
