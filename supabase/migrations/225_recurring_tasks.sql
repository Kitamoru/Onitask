-- ============================================================================
-- 225_recurring_tasks.sql
-- onitask · Повторяющиеся задачи (daily/weekly/monthly) из шаблонов.
--
--   recurring_tasks — расписание создания задачи из task_templates:
--   frequency daily|weekly (day_of_week 1=Пн..7=Вс) | monthly (day_of_month
--   1..31, в коротком месяце прижимается к последнему дню); time_of_day
--   'HH:MM' в IANA timezone; next_run_at — UTC.
--   recurring_task_runs — идемпотентность по (recurring_id, occurrence_at):
--   одна задача на одно вхождение даже при ретрае/гонке.
--   RLS service-only; права проверяют доменные тулы.
--
-- RPC claim_due_recurring_tasks(p_limit) — клейм due-расписаний (SKIP LOCKED,
--   возврат зависших processing > 5 минут).
-- RPC run_recurring_task(p_recurring_id, p_occurrence_at) — атомарно:
--   проверяет enabled/шаблон/активного создателя, создаёт задачу из шаблона
--   (create_task_from_template), пишет run; повтор возвращает duplicate без
--   создания второй задачи.
-- pg_cron: task-recurrence-sweep раз в минуту → POST /api/automation/sweep
--          (URL из Vault: automation_sweep_url; Bearer service_role_key).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.recurring_tasks (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  template_id           uuid        NOT NULL REFERENCES public.task_templates(id) ON DELETE CASCADE,
  name                  text        CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 120),
  frequency             text        NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  day_of_week           integer     CHECK (day_of_week IS NULL OR day_of_week BETWEEN 1 AND 7),
  day_of_month          integer     CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 31),
  time_of_day           text        NOT NULL CHECK (time_of_day ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  timezone              text        NOT NULL DEFAULT 'UTC',
  enabled               boolean     NOT NULL DEFAULT true,
  next_run_at           timestamptz NOT NULL,
  last_run_at           timestamptz,
  last_status           text,
  last_error            text,
  attempts              integer     NOT NULL DEFAULT 0,
  processing_started_at timestamptz,
  created_by            uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT recurring_tasks_frequency_fields_check CHECK (
    (frequency = 'weekly' AND day_of_week BETWEEN 1 AND 7 AND day_of_month IS NULL)
    OR (frequency = 'monthly' AND day_of_month BETWEEN 1 AND 31 AND day_of_week IS NULL)
    OR (frequency = 'daily' AND day_of_week IS NULL AND day_of_month IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_recurring_tasks_workspace_enabled
  ON public.recurring_tasks (workspace_id, enabled);
CREATE INDEX IF NOT EXISTS idx_recurring_tasks_due
  ON public.recurring_tasks (enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_recurring_tasks_template
  ON public.recurring_tasks (template_id);
CREATE INDEX IF NOT EXISTS idx_recurring_tasks_created_by
  ON public.recurring_tasks (created_by);

DROP TRIGGER IF EXISTS trg_recurring_tasks_updated_at ON public.recurring_tasks;
CREATE TRIGGER trg_recurring_tasks_updated_at
  BEFORE UPDATE ON public.recurring_tasks
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.recurring_tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.recurring_tasks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.recurring_tasks TO service_role;

COMMENT ON TABLE public.recurring_tasks IS
  'Повторяющиеся задачи из шаблонов: daily/weekly/monthly, IANA timezone, next_run_at UTC. Service-only.';

CREATE TABLE IF NOT EXISTS public.recurring_task_runs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_id  uuid        NOT NULL REFERENCES public.recurring_tasks(id) ON DELETE CASCADE,
  occurrence_at timestamptz NOT NULL,
  task_id       uuid        REFERENCES public.tasks(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (recurring_id, occurrence_at)
);

CREATE INDEX IF NOT EXISTS idx_recurring_task_runs_recurring
  ON public.recurring_task_runs (recurring_id, occurrence_at DESC);
CREATE INDEX IF NOT EXISTS idx_recurring_task_runs_task
  ON public.recurring_task_runs (task_id);

ALTER TABLE public.recurring_task_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.recurring_task_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.recurring_task_runs TO service_role;

COMMENT ON TABLE public.recurring_task_runs IS
  'Запуски повторяющихся задач: UNIQUE(recurring_id, occurrence_at) — идемпотентность вхождения. Service-only.';

CREATE OR REPLACE FUNCTION public.claim_due_recurring_tasks(p_limit integer DEFAULT 3)
RETURNS SETOF public.recurring_tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 3), 10));
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT r.id
    FROM public.recurring_tasks r
    WHERE r.enabled = true
      AND r.next_run_at <= now()
      AND (
        r.processing_started_at IS NULL
        OR r.processing_started_at < now() - interval '5 minutes'
      )
    ORDER BY r.next_run_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.recurring_tasks r
  SET processing_started_at = now()
  FROM due
  WHERE r.id = due.id
  RETURNING r.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_recurring_tasks(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_recurring_tasks(integer) TO service_role;

COMMENT ON FUNCTION public.claim_due_recurring_tasks(integer) IS
  'Клейм до p_limit просроченных enabled-повторений (SKIP LOCKED, возврат зависших processing > 5 мин). Service-role only.';

CREATE OR REPLACE FUNCTION public.run_recurring_task(
  p_recurring_id uuid,
  p_occurrence_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_r public.recurring_tasks%ROWTYPE;
  v_tpl public.task_templates%ROWTYPE;
  v_creator_active boolean;
  v_existing_task uuid;
  v_result jsonb;
  v_task_id uuid;
BEGIN
  SELECT * INTO v_r FROM public.recurring_tasks WHERE id = p_recurring_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'recurring_not_found';
  END IF;
  IF NOT v_r.enabled THEN
    RETURN jsonb_build_object('ok', true, 'created', false, 'reason', 'disabled');
  END IF;
  SELECT task_id INTO v_existing_task
  FROM public.recurring_task_runs
  WHERE recurring_id = p_recurring_id AND occurrence_at = p_occurrence_at;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true, 'created', false, 'reason', 'duplicate', 'task_id', v_existing_task
    );
  END IF;
  SELECT * INTO v_tpl
  FROM public.task_templates
  WHERE id = v_r.template_id AND workspace_id = v_r.workspace_id AND is_archived = false;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'template_not_found';
  END IF;
  IF v_r.created_by IS NULL THEN
    RAISE EXCEPTION 'creator_inactive';
  END IF;
  SELECT is_active INTO v_creator_active
  FROM public.workers
  WHERE id = v_r.created_by AND workspace_id = v_r.workspace_id;
  IF NOT FOUND OR v_creator_active IS NOT TRUE THEN
    RAISE EXCEPTION 'creator_inactive';
  END IF;

  v_result := public.create_task_from_template(
    v_r.workspace_id,
    v_tpl.title,
    v_tpl.description_template,
    v_tpl.priority,
    v_tpl.tags,
    v_tpl.complexity,
    v_tpl.cognitive_weight,
    'backlog',
    v_r.created_by,
    NULL,
    NULL,
    NULL,
    'manual',
    v_tpl.checklist
  );
  v_task_id := (v_result->'task'->>'id')::uuid;
  INSERT INTO public.recurring_task_runs (recurring_id, occurrence_at, task_id)
  VALUES (p_recurring_id, p_occurrence_at, v_task_id);

  RETURN jsonb_build_object(
    'ok', true,
    'created', true,
    'task_id', v_task_id,
    'task', v_result->'task',
    'subtasks', v_result->'subtasks'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.run_recurring_task(uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_recurring_task(uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.run_recurring_task(uuid, timestamptz) IS
  'Атомарно создаёт задачу из шаблона для одного вхождения recurring-расписания; повтор возвращает duplicate. Service-role only.';

-- ---------------------------------------------------------------------------
-- Cron: task-recurrence-sweep раз в минуту → Next /api/automation/sweep
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'automation_sweep_url') THEN
    PERFORM vault.create_secret(
      'https://onitask.vercel.app/api/automation/sweep',
      'automation_sweep_url',
      'URL sweep-воркера повторяющихся задач (pg_cron).'
    );
  END IF;
END $$;

SELECT cron.unschedule('task-recurrence-sweep')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'task-recurrence-sweep');

SELECT cron.schedule(
  'task-recurrence-sweep',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'automation_sweep_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE((SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key'), '')
    ),
    body := '{}'::jsonb
  );
  $$
);
