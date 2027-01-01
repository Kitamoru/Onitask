-- ============================================================================
-- 221_report_schedules.sql
-- onitask · Расписания доставки отчётов в Telegram (этап 2 отчётного ТР).
--
--   report_schedules — расписание для сохранённого report_definition:
--   daily / weekly (day_of_week 1=Пн..7=Вс) / monthly (day_of_month 1..31,
--   в коротком месяце прижимается к последнему дню); time_of_day 'HH:MM' в
--   IANA-таймзоне timezone; next_run_at — UTC. Период отчёта — всегда UTC.
--   RLS service-only; права и видимость проверяют доменные тулы.
--
-- RPC (service_role): claim_due_report_schedules(p_limit) — атомарный клейм
--   просроченных расписаний (FOR UPDATE SKIP LOCKED, защита от зависших
--   processing > 5 минут).
-- pg_cron: report-sweep раз в минуту → POST /api/reports/sweep
--          (URL из Vault: report_sweep_url; Bearer service_role_key).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.report_schedules (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  report_id             uuid        NOT NULL REFERENCES public.report_definitions(id) ON DELETE CASCADE,
  created_by            uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  chat_id               bigint      NOT NULL,
  message_thread_id     bigint,
  format                text        NOT NULL DEFAULT 'chat'
                                    CHECK (format IN ('chat', 'xlsx', 'pdf')),
  frequency             text        NOT NULL
                                    CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  day_of_week           integer     CHECK (day_of_week IS NULL OR day_of_week BETWEEN 1 AND 7),
  day_of_month          integer     CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 31),
  time_of_day           text        NOT NULL
                                    CHECK (time_of_day ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  timezone              text        NOT NULL DEFAULT 'UTC',
  enabled               boolean     NOT NULL DEFAULT true,
  next_run_at           timestamptz NOT NULL,
  last_run_at           timestamptz,
  last_status           text,
  last_error            text,
  attempts              integer     NOT NULL DEFAULT 0,
  processing_started_at timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT report_schedules_frequency_fields_check CHECK (
    (frequency = 'weekly' AND day_of_week BETWEEN 1 AND 7 AND day_of_month IS NULL)
    OR (frequency = 'monthly' AND day_of_month BETWEEN 1 AND 31 AND day_of_week IS NULL)
    OR (frequency = 'daily' AND day_of_week IS NULL AND day_of_month IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_report_schedules_workspace_enabled
  ON public.report_schedules (workspace_id, enabled);
CREATE INDEX IF NOT EXISTS idx_report_schedules_due
  ON public.report_schedules (enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_report_schedules_report
  ON public.report_schedules (report_id);
CREATE INDEX IF NOT EXISTS idx_report_schedules_created_by
  ON public.report_schedules (created_by);

DROP TRIGGER IF EXISTS trg_report_schedules_updated_at ON public.report_schedules;
CREATE TRIGGER trg_report_schedules_updated_at
  BEFORE UPDATE ON public.report_schedules
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.report_schedules ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.report_schedules FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.report_schedules TO service_role;

COMMENT ON TABLE public.report_schedules IS
  'Расписания доставки отчётов в Telegram-чат (daily/weekly/monthly, IANA timezone доставки, UTC-период отчёта). Service-only.';

-- ---------------------------------------------------------------------------
-- Атомарный клейм просроченных расписаний
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_due_report_schedules(p_limit integer DEFAULT 3)
RETURNS SETOF public.report_schedules
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 3), 10));
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT s.id
    FROM public.report_schedules s
    WHERE s.enabled = true
      AND s.next_run_at <= now()
      AND (
        s.processing_started_at IS NULL
        OR s.processing_started_at < now() - interval '5 minutes'
      )
    ORDER BY s.next_run_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.report_schedules s
  SET processing_started_at = now()
  FROM due
  WHERE s.id = due.id
  RETURNING s.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_report_schedules(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_report_schedules(integer) TO service_role;

COMMENT ON FUNCTION public.claim_due_report_schedules(integer) IS
  'Клейм до p_limit просроченных enabled-расписаний отчётов (SKIP LOCKED, возврат зависших processing > 5 мин). Service-role only.';

-- ---------------------------------------------------------------------------
-- Cron: report-sweep раз в минуту → Next /api/reports/sweep
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'report_sweep_url') THEN
    PERFORM vault.create_secret(
      'https://onitask.vercel.app/api/reports/sweep',
      'report_sweep_url',
      'URL sweep-воркера расписаний отчётов (pg_cron).'
    );
  END IF;
END $$;

SELECT cron.unschedule('report-sweep')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'report-sweep');

SELECT cron.schedule(
  'report-sweep',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'report_sweep_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE((SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key'), '')
    ),
    body := '{}'::jsonb
  );
  $$
);
