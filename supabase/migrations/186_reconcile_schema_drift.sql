-- ============================================================================
-- 186_reconcile_schema_drift.sql
-- ONIT-52: сверка боевой схемы с репозиторием (2026-12-20).
--
-- Найдено расхождение: часть объектов боевой базы отсутствует в репозитории,
-- поэтому база, собранная из миграций репозитория, не совпадала с боевой:
--   1) public.calendar_connections.caldav_password_b64 + именованный CHECK
--      calendar_connections_sync_requires_caldav_password
--      (в базе применены миграцией calendar_connection_caldav_credentials,
--       в репозитории их не было; колонку выбирает Edge-функция
--       supabase/functions/calendar-sync/index.ts);
--   2) шесть индексов, объявленных в боевой базе, но не в репозитории:
--      idx_calendar_events_created_by, idx_calendar_events_updated_by,
--      idx_invite_links_code_active (UNIQUE partial), idx_task_comments_author_id,
--      idx_task_comments_parent_id, idx_task_comments_ref_task_id;
--   3) триггер trg_review_state (BEFORE UPDATE OF "column" ON tasks)
--      -> public.review_state_check(): функция в репозитории есть, триггер — нет.
--
-- Миграция идемпотентна: в боевой базе все объекты уже существуют, применение — no-op.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Колонка CalDAV-пароля и CHECK
-- ---------------------------------------------------------------------------
ALTER TABLE public.calendar_connections
  ADD COLUMN IF NOT EXISTS caldav_password_b64 text;

COMMENT ON COLUMN public.calendar_connections.caldav_password_b64 IS
  'App password для Yandex CalDAV, зашифрован AES-256-GCM (INV-17, Edge Function only). NULL = не задан, синк невозможен (CAL-07).';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'calendar_connections_sync_requires_caldav_password'
       AND conrelid = 'public.calendar_connections'::regclass
  ) THEN
    ALTER TABLE public.calendar_connections
      ADD CONSTRAINT calendar_connections_sync_requires_caldav_password
      CHECK (last_sync_at IS NULL OR caldav_password_b64 IS NOT NULL);
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Индексы, отсутствовавшие в репозитории
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_calendar_events_created_by
  ON public.calendar_events (created_by);

CREATE INDEX IF NOT EXISTS idx_calendar_events_updated_by
  ON public.calendar_events (updated_by);

CREATE UNIQUE INDEX IF NOT EXISTS idx_invite_links_code_active
  ON public.invite_links (code)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_task_comments_author_id
  ON public.task_comments (author_id);

CREATE INDEX IF NOT EXISTS idx_task_comments_parent_id
  ON public.task_comments (parent_id);

CREATE INDEX IF NOT EXISTS idx_task_comments_ref_task_id
  ON public.task_comments (ref_task_id);

-- ---------------------------------------------------------------------------
-- 3. Триггер ревью-состояния
-- ---------------------------------------------------------------------------
CREATE OR REPLACE TRIGGER trg_review_state
  BEFORE UPDATE OF "column" ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.review_state_check();
