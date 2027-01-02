-- ============================================================================
-- 227_enrich_worker_batch.sql
-- onitask · ai_hint v2 §3.13: batch-claim card-jobs, приоритеты и fairness,
-- reclaim зависших processing, health-мониторинг, cron 30s + pg_net timeout.
--
-- Проверено на проде (2027-01-02): pg_cron 1.6.4 поддерживает '30 seconds';
-- pg_net.http_post по умолчанию timeout_milliseconds=5000 — для batch
-- выставляем явный таймаут; enrich-task-worker сейчас 1/min (jobid 44),
-- monitor-enrichment-queue удалён миграцией 003.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Поля очереди: priority (100=fresh, 10=backfill) и attempts (reclaim)
-- ---------------------------------------------------------------------------
ALTER TABLE public.enrichment_queue
  ADD COLUMN IF NOT EXISTS priority smallint NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

ALTER TABLE public.enrichment_queue
  DROP CONSTRAINT IF EXISTS enrichment_queue_priority_check;
ALTER TABLE public.enrichment_queue
  ADD CONSTRAINT enrichment_queue_priority_check CHECK (priority >= 0);

CREATE INDEX IF NOT EXISTS idx_enrichment_queue_claim_card
  ON public.enrichment_queue (priority DESC, scheduled_at ASC, created_at ASC)
  WHERE type = 'card' AND status = 'pending';

CREATE INDEX IF NOT EXISTS idx_enrichment_queue_processing_card
  ON public.enrichment_queue (locked_at)
  WHERE type = 'card' AND status = 'processing';

CREATE INDEX IF NOT EXISTS idx_enrichment_queue_card_processed
  ON public.enrichment_queue (processed_at)
  WHERE type = 'card' AND status IN ('done', 'failed');

-- ---------------------------------------------------------------------------
-- 2. enqueue_task_enrichment: p_priority (default 100; backfill передаёт 10)
--    - fresh событие поверх pending-backfill поднимает priority и переносит
--      scheduled_at на актуальный (не ждёт растянутого backfill-слота);
--    - события одного приоритета сохраняют хвостовой дебаунс GREATEST.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.enqueue_task_enrichment(uuid, int, int, boolean);

CREATE OR REPLACE FUNCTION public.enqueue_task_enrichment(
  p_task_id uuid,
  p_delay_seconds int DEFAULT 30,
  p_min_interval_seconds int DEFAULT 0,
  p_require_standard boolean DEFAULT false,
  p_priority integer DEFAULT 100
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_task record;
  v_mode text;
  v_last timestamptz;
  v_sched timestamptz;
  v_priority smallint;
  v_inserted int := 0;
BEGIN
  IF pg_catalog.current_setting('app.skip_enrichment_triggers', true) = 'true' THEN
    RETURN false;
  END IF;

  SELECT t.workspace_id, t.parent_task_id, t."column", t.is_inbox,
         t.enrichment_strategy, t.assigned_to
    INTO v_task
    FROM public.tasks t
   WHERE t.id = p_task_id;

  IF NOT FOUND OR v_task.parent_task_id IS NOT NULL OR v_task."column" = 'done'
     OR v_task.is_inbox = true THEN
    RETURN false;
  END IF;

  -- ADR-2026-09-29 (решение пользователя 2027-01-02): задачи с исполнителем-агентом не обогащаем.
  IF v_task.assigned_to IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.workers w
     WHERE w.id = v_task.assigned_to AND w.type = 'agent'
  ) THEN
    RETURN false;
  END IF;

  IF v_task.enrichment_strategy = 'light' THEN
    v_mode := 'light';
  ELSIF COALESCE(v_task.enrichment_strategy, 'standard') = 'standard' THEN
    v_mode := 'standard';
  ELSE
    RETURN false;  -- 'skip' и неизвестные значения не обогащаем
  END IF;

  IF COALESCE(p_require_standard, false) AND v_mode <> 'standard' THEN
    RETURN false;  -- фоновые события обновляют только standard-подсказки
  END IF;

  v_sched := now() + make_interval(secs => GREATEST(COALESCE(p_delay_seconds, 0), 0));
  IF COALESCE(p_min_interval_seconds, 0) > 0 THEN
    SELECT e.enriched_at INTO v_last
      FROM public.task_enrichments e
     WHERE e.task_id = p_task_id;
    IF v_last IS NOT NULL THEN
      v_sched := GREATEST(v_sched, v_last + make_interval(secs => p_min_interval_seconds));
    END IF;
  END IF;

  v_priority := GREATEST(0, LEAST(COALESCE(p_priority, 100), 1000))::smallint;

  INSERT INTO public.enrichment_queue (workspace_id, type, payload, status, scheduled_at, priority)
  VALUES (
    v_task.workspace_id,
    'card',
    jsonb_build_object('task_id', p_task_id, 'mode', v_mode),
    'pending',
    v_sched,
    v_priority
  )
  ON CONFLICT (workspace_id, (payload->>'task_id')) WHERE type = 'card' AND status = 'pending'
  DO UPDATE SET
    scheduled_at = CASE
      WHEN EXCLUDED.priority > enrichment_queue.priority THEN EXCLUDED.scheduled_at
      ELSE GREATEST(enrichment_queue.scheduled_at, EXCLUDED.scheduled_at)
    END,
    priority = GREATEST(enrichment_queue.priority, EXCLUDED.priority);

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_task_enrichment(uuid, int, int, boolean, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_task_enrichment(uuid, int, int, boolean, integer)
  TO service_role;

COMMENT ON FUNCTION public.enqueue_task_enrichment(uuid, int, int, boolean, integer) IS
  'ai_hint v2 (226/227): ставит card-job с guard inbox/done/subtask/skip/agent, отложенным cooldown, хвостовым дебаунсом и priority (100 fresh, 10 backfill); cooldown не теряет событие; p_require_standard отсекает light для фоновых событий.';

-- ---------------------------------------------------------------------------
-- 3. Batch-claim: reclaim зависших processing + priority + round-robin по workspace
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_next_card_jobs(
  p_limit integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 600
) RETURNS SETOF public.enrichment_queue
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 5), 20));
  v_lease integer := GREATEST(60, LEAST(COALESCE(p_lease_seconds, 600), 3600));
  v_now timestamptz := now();
BEGIN
  -- Зависшие processing (edge не дошёл до processed_at): вернуть в очередь,
  -- после 3 reclaim — failed. Reclaim-ы не бесконечны.
  UPDATE public.enrichment_queue q
     SET attempts = q.attempts + 1,
         status = CASE WHEN q.attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END,
         processed_at = CASE WHEN q.attempts + 1 >= 3 THEN v_now ELSE NULL END,
         locked_at = NULL,
         scheduled_at = CASE
           WHEN q.attempts + 1 >= 3 THEN q.scheduled_at
           ELSE v_now + make_interval(secs => LEAST(300, 30 * (q.attempts + 1)))
         END
   WHERE q.type = 'card'
     AND q.status = 'processing'
     AND q.locked_at IS NOT NULL
     AND q.locked_at < v_now - make_interval(secs => v_lease);

  RETURN QUERY
  WITH due AS (
    SELECT q.id, q.workspace_id, q.priority, q.scheduled_at, q.created_at,
           row_number() OVER (
             PARTITION BY q.workspace_id
             ORDER BY q.priority DESC, q.scheduled_at ASC, q.created_at ASC
           ) AS ws_rank
    FROM public.enrichment_queue q
    WHERE q.type = 'card'
      AND q.status = 'pending'
      AND q.scheduled_at <= v_now
  ),
  picked AS (
    SELECT q.id
    FROM public.enrichment_queue q
    JOIN due d ON d.id = q.id
    ORDER BY d.priority DESC, d.ws_rank ASC, d.scheduled_at ASC, d.created_at ASC
    LIMIT v_limit
    FOR UPDATE OF q SKIP LOCKED
  )
  UPDATE public.enrichment_queue q
     SET status = 'processing',
         locked_at = v_now
    FROM picked p
   WHERE q.id = p.id
     AND q.status = 'pending'
  RETURNING q.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_card_jobs(integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_card_jobs(integer, integer) TO service_role;

COMMENT ON FUNCTION public.claim_next_card_jobs(integer, integer) IS
  'ai_hint v2 (227): атомарно клеймит до p_limit card-jobs (FOR UPDATE SKIP LOCKED) по priority DESC и round-robin workspace (ws_rank), scheduled_at <= now(); возвращает зависшие processing старше lease (attempts+1, 3 → failed). Service-role only.';

CREATE OR REPLACE FUNCTION public.release_card_jobs(p_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  UPDATE public.enrichment_queue q
     SET status = 'pending',
         locked_at = NULL,
         scheduled_at = LEAST(q.scheduled_at, now())
   WHERE q.id = ANY(COALESCE(p_ids, ARRAY[]::uuid[]))
     AND q.type = 'card'
     AND q.status = 'processing';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.release_card_jobs(uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_card_jobs(uuid[]) TO service_role;

COMMENT ON FUNCTION public.release_card_jobs(uuid[]) IS
  'ai_hint v2 (227): возвращает незапущенные claimed card-jobs в pending (locked_at=NULL, scheduled_at<=now), когда batch-loop не уложился в бюджет. Service-role only.';

-- ---------------------------------------------------------------------------
-- 4. Health-метрики и алерты по очереди (SQL, без отдельной Edge-функции)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enrichment_queue_health()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
WITH card AS (
  SELECT * FROM public.enrichment_queue WHERE type = 'card'
),
recent AS (
  SELECT
    count(*) FILTER (WHERE status = 'done') AS done_count,
    count(*) FILTER (WHERE status = 'failed') AS failed_count,
    avg(EXTRACT(EPOCH FROM (processed_at - locked_at)))
      FILTER (WHERE status = 'done' AND locked_at IS NOT NULL) AS avg_proc_s
  FROM card
  WHERE processed_at IS NOT NULL
    AND processed_at > now() - interval '1 hour'
)
SELECT jsonb_build_object(
  'pending_card_jobs', (SELECT count(*)::int FROM card WHERE status = 'pending'),
  'due_pending_card_jobs', (SELECT count(*)::int FROM card WHERE status = 'pending' AND scheduled_at <= now()),
  'oldest_pending_age_sec', (
    SELECT COALESCE(GREATEST(0, EXTRACT(EPOCH FROM (now() - min(scheduled_at))))::int, 0)
    FROM card WHERE status = 'pending' AND scheduled_at <= now()
  ),
  'processing_card_jobs', (SELECT count(*)::int FROM card WHERE status = 'processing'),
  'stale_processing_card_jobs', (
    SELECT count(*)::int FROM card
    WHERE status = 'processing' AND locked_at IS NOT NULL AND locked_at < now() - interval '10 minutes'
  ),
  'oldest_processing_age_sec', (
    SELECT COALESCE(GREATEST(0, EXTRACT(EPOCH FROM (now() - min(locked_at))))::int, 0)
    FROM card WHERE status = 'processing' AND locked_at IS NOT NULL
  ),
  'processed_last_hour', (SELECT COALESCE(done_count, 0)::int FROM recent),
  'failed_last_hour', (SELECT COALESCE(failed_count, 0)::int FROM recent),
  'failed_rate_1h', (
    SELECT CASE WHEN done_count + failed_count = 0 THEN 0
                ELSE round(failed_count::numeric / (done_count + failed_count), 3) END
    FROM recent
  ),
  'avg_processing_seconds', (SELECT COALESCE(round(avg_proc_s::numeric, 2), 0) FROM recent),
  'queue_by_workspace', (
    SELECT COALESCE(jsonb_object_agg(workspace_id::text, n), '{}'::jsonb)
    FROM (
      SELECT workspace_id, count(*)::int AS n
      FROM card WHERE status = 'pending'
      GROUP BY workspace_id
      ORDER BY n DESC
      LIMIT 20
    ) q
  )
);
$$;

REVOKE ALL ON FUNCTION public.enrichment_queue_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enrichment_queue_health() TO service_role;

COMMENT ON FUNCTION public.enrichment_queue_health() IS
  'ai_hint v2 (227): health-метрики card-очереди (pending/due/oldest age/processing/stale/processed/ failed rate по часу/queue_by_workspace). Service-role only.';

CREATE OR REPLACE FUNCTION public.check_enrichment_queue_health()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_alerted integer := 0;
  r record;
BEGIN
  FOR r IN
    SELECT q.workspace_id,
           count(*) FILTER (WHERE q.status = 'pending' AND q.scheduled_at <= now()) AS due_pending,
           COALESCE(GREATEST(0, EXTRACT(EPOCH FROM (
             now() - min(q.scheduled_at) FILTER (WHERE q.status = 'pending' AND q.scheduled_at <= now())
           )))::int, 0) AS oldest_due_age_sec,
           count(*) FILTER (WHERE q.status = 'processing') AS processing,
           count(*) FILTER (WHERE q.status = 'processing' AND q.locked_at IS NOT NULL
                              AND q.locked_at < now() - interval '10 minutes') AS stale_processing
    FROM public.enrichment_queue q
    WHERE q.type = 'card'
      AND q.status IN ('pending', 'processing')
    GROUP BY q.workspace_id
    HAVING count(*) FILTER (WHERE q.status = 'pending' AND q.scheduled_at <= now()) > 20
        OR COALESCE(GREATEST(0, EXTRACT(EPOCH FROM (
             now() - min(q.scheduled_at) FILTER (WHERE q.status = 'pending' AND q.scheduled_at <= now())
           )))::int, 0) > 600
        OR count(*) FILTER (WHERE q.status = 'processing' AND q.locked_at IS NOT NULL
                              AND q.locked_at < now() - interval '10 minutes') > 0
  LOOP
    -- Подавление дублей: один queue-health алерт на workspace в час.
    IF EXISTS (
      SELECT 1 FROM public.enrichment_queue q
       WHERE q.type = 'bot_notify'
         AND q.workspace_id = r.workspace_id
         AND q.payload->>'alert_type' = 'enrichment_degraded'
         AND q.payload->>'source' = 'enrichment_queue_health'
         AND (
           (q.status = 'pending' AND q.created_at > now() - interval '1 hour')
           OR COALESCE(q.processed_at, q.created_at) > now() - interval '1 hour'
         )
    ) THEN
      CONTINUE;
    END IF;

    INSERT INTO public.enrichment_queue (workspace_id, type, payload, status, scheduled_at, priority)
    VALUES (
      r.workspace_id,
      'bot_notify',
      jsonb_build_object(
        'workspace_id', r.workspace_id,
        'alert_type', 'enrichment_degraded',
        'source', 'enrichment_queue_health',
        'text', format(
          '⚠️ Очередь обогащения задач: в ожидании %s (просрочено), максимальное ожидание %s мин, в обработке %s (зависших %s).',
          r.due_pending,
          round(r.oldest_due_age_sec / 60.0, 1),
          r.processing,
          r.stale_processing
        )
      ),
      'pending',
      now(),
      100
    );
    v_alerted := v_alerted + 1;
  END LOOP;
  RETURN v_alerted;
END;
$$;

REVOKE ALL ON FUNCTION public.check_enrichment_queue_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_enrichment_queue_health() TO service_role;

COMMENT ON FUNCTION public.check_enrichment_queue_health() IS
  'ai_hint v2 (227): cron-алерт по очереди card (порог: due>20 / oldest_due_age>600с / stale processing>10мин), пишет bot_notify enrichment_degraded в workspace-группу с подавлением 1 час.';

-- ---------------------------------------------------------------------------
-- 5. Cron: enrich-task-worker → '30 seconds' + pg_net timeout 60s; мониторинг 5 мин
-- ---------------------------------------------------------------------------
SELECT cron.unschedule('enrich-task-worker')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'enrich-task-worker');

SELECT cron.schedule(
  'enrich-task-worker',
  '30 seconds',
  $$
  SELECT net.http_post(
    url := public.get_edge_fn_url() || '/enrich-task',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(public.get_background_worker_secret(), '')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

SELECT cron.unschedule('monitor-enrichment-queue')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'monitor-enrichment-queue');

SELECT cron.unschedule('enrichment-queue-monitor')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'enrichment-queue-monitor');

SELECT cron.schedule(
  'enrichment-queue-monitor',
  '*/5 * * * *',
  $$SELECT public.check_enrichment_queue_health()$$
);
