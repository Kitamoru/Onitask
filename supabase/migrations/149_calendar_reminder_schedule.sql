-- ============================================================================
-- 149_calendar_reminder_schedule.sql
-- Календарные напоминания: планирование job'а, отмена и cron-воркер.
--
-- До сих пор цепочка не работала целиком:
--   * триггеров на calendar_events не было — функция trg_schedule_calendar_reminder
--     из миграции 121 лежала не прикреплённой («триггер пока не установлен»);
--   * cron-задачи, вызывающей Edge Function calendar-reminder, не было;
--   * в очереди не было ни одного job'а.
--
-- Что меняем относительно 121:
--   * type 'bot_notify' → 'calendar_reminder'. bot-notify забирает ВСЕ pending
--     job'ы типа 'bot_notify' без фильтра по scheduled_at, а для незнакомого
--     alert_type уходит в broadcast по чатам доски: напоминание было бы съедено
--     за минуту и разослано мусорной карточкой. Отдельный тип изолирует очередь.
--   * отмена старого job'а — DELETE, а не status='cancelled': такого статуса нет
--     в enrichment_queue_status_check (pending/processing/done/failed).
--   * workspace_id (NOT NULL) с фолбэком на profiles.last_active_workspace_id:
--     без активной доски вставка падала бы и роняла INSERT/UPDATE события.
--   * триггер на DELETE: удалили событие — напоминание не нужно.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Отдельный тип очереди
-- ---------------------------------------------------------------------------
ALTER TABLE public.enrichment_queue DROP CONSTRAINT enrichment_queue_type_check;

ALTER TABLE public.enrichment_queue ADD CONSTRAINT enrichment_queue_type_check
  CHECK (type = ANY (ARRAY[
    'card'::text,
    'suggestion'::text,
    'flow_alert'::text,
    'bot_notify'::text,
    'duplicate_check'::text,
    'doc_process'::text,
    'calendar_reminder'::text
  ]));

-- ---------------------------------------------------------------------------
-- 2. Защита от дублей: не больше одного pending-напоминания на событие
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_enrichment_queue_calendar_reminder_pending
  ON public.enrichment_queue ((payload->>'event_id'))
  WHERE status = 'pending' AND type = 'calendar_reminder';

-- ---------------------------------------------------------------------------
-- 3. Планирование напоминания
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_schedule_calendar_reminder()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_workspace_id uuid;
BEGIN
  IF NEW.profile_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Снимаем ранее запланированный job: время могло измениться, напоминание могли
  -- выключить, событие могло переехать в прошлое.
  DELETE FROM public.enrichment_queue
  WHERE type = 'calendar_reminder'
    AND payload->>'event_id' = NEW.id::text
    AND status = 'pending';

  IF NEW.reminder_minutes_before IS NULL OR NEW.start_at <= NOW() THEN
    RETURN NEW;
  END IF;

  -- workspace_id в очереди NOT NULL, а у личного календаря доски нет: берём
  -- первую активную доску профиля, запасной вариант — последняя открытая.
  SELECT w.workspace_id INTO v_workspace_id
  FROM public.workers w
  WHERE w.source_id = NEW.profile_id::text
    AND w.is_active
  ORDER BY w.id
  LIMIT 1;

  IF v_workspace_id IS NULL THEN
    SELECT p.last_active_workspace_id INTO v_workspace_id
    FROM public.profiles p
    WHERE p.id = NEW.profile_id;
  END IF;

  -- Доску определить не удалось — событие сохраняем, напоминание не ставим.
  IF v_workspace_id IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.enrichment_queue (
    workspace_id,
    type,
    payload,
    scheduled_at,
    status
  ) VALUES (
    v_workspace_id,
    'calendar_reminder',
    jsonb_build_object(
      'workspace_id', v_workspace_id::text,
      'alert_type',   'calendar_reminder',
      'event_id',     NEW.id::text,
      'profile_id',   NEW.profile_id::text
    ),
    NEW.start_at - (NEW.reminder_minutes_before || ' minutes')::interval,
    'pending'
  )
  ON CONFLICT DO NOTHING;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.trg_schedule_calendar_reminder() IS
  'Планирует напоминание о событии календаря в enrichment_queue (type=calendar_reminder).';

-- ---------------------------------------------------------------------------
-- 4. Отмена напоминания при удалении события
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_cancel_calendar_reminder()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  DELETE FROM public.enrichment_queue
  WHERE type = 'calendar_reminder'
    AND payload->>'event_id' = OLD.id::text
    AND status = 'pending';

  RETURN OLD;
END;
$function$;

COMMENT ON FUNCTION public.trg_cancel_calendar_reminder() IS
  'Снимает pending-напоминание при удалении события календаря.';

-- ---------------------------------------------------------------------------
-- 5. Триггеры на calendar_events
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_calendar_reminder_schedule ON public.calendar_events;

CREATE TRIGGER trg_calendar_reminder_schedule
  AFTER INSERT OR UPDATE OF start_at, reminder_minutes_before
  ON public.calendar_events
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_schedule_calendar_reminder();

DROP TRIGGER IF EXISTS trg_calendar_reminder_cancel ON public.calendar_events;

CREATE TRIGGER trg_calendar_reminder_cancel
  AFTER DELETE ON public.calendar_events
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_cancel_calendar_reminder();

-- ---------------------------------------------------------------------------
-- 6. Секрет вызова Edge Function (паттерн 092 / bot-notify)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'calendar_reminder_cron_secret') THEN
    PERFORM vault.create_secret(
      encode(gen_random_bytes(32), 'hex'),
      'calendar_reminder_cron_secret',
      'Bearer-токен вызова Edge Function calendar-reminder (pg_cron).'
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_calendar_reminder_cron_secret()
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'vault', 'public'
AS $$
  SELECT decrypted_secret
  FROM vault.decrypted_secrets
  WHERE name = 'calendar_reminder_cron_secret'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_calendar_reminder_cron_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_calendar_reminder_cron_secret() TO service_role;

COMMENT ON FUNCTION public.get_calendar_reminder_cron_secret() IS
  'Bearer-секрет вызова Edge Function calendar-reminder. Service-role only (acl как у get_bot_notify_cron_secret).';

-- ---------------------------------------------------------------------------
-- 7. Cron-воркер: раз в минуту
-- ---------------------------------------------------------------------------
SELECT cron.unschedule('calendar-reminder-worker')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'calendar-reminder-worker');

SELECT cron.schedule(
  'calendar-reminder-worker',
  '* * * * *',
  $$
  SELECT net.http_post(
    url     := public.get_edge_fn_url() || '/calendar-reminder',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(public.get_calendar_reminder_cron_secret(), '')
    ),
    body    := '{}'::jsonb
  );
  $$
);

-- ---------------------------------------------------------------------------
-- 8. Бэкфилл уже существующих будущих событий
-- ---------------------------------------------------------------------------
-- Триггеры срабатывают только на запись. Обновляем reminder_minutes_before на то
-- же значение: UPDATE OF срабатывает, данные не меняются, планирование делает сам
-- триггер — без копии его логики.
UPDATE public.calendar_events
SET reminder_minutes_before = reminder_minutes_before
WHERE reminder_minutes_before IS NOT NULL
  AND profile_id IS NOT NULL
  AND start_at > NOW();
