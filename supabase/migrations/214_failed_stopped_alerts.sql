-- ============================================================================
-- 214_failed_stopped_alerts.sql
-- Уведомления "failed" и "stopped" + повтор упавшего прогона.
--
--   trg_agent_run_failed_notify  — agent_runs.status -> failed: ставит
--     bot_notify(alert_type='failed') только если реакция человека нужна:
--     задача не done, нет активной эскалации (needs_human), нет
--     dispatch_blocked, нет открытого claim и нет pending dispatch_outbox
--     (авто-повтор), нет уже pending/processing failed-джобы по задаче.
--   trg_task_stopped_notify      — tasks.metadata.dispatch_blocked стал true:
--     ставит bot_notify(alert_type='stopped') с последним execution_id.
--     Ловит ops_cancel и checkpoint stop; дубли pending подавляются.
--   operator_retry_failed_task   — «Повторить» для failed-пункта без
--     эскалации (operator_retry_escalation при needs_human=false — no-op):
--     ставит dispatch_outbox attempt=1 активному агенту, помечает failed-
--     прогоны processed в attention_item_state, пишет системный комментарий.
--
-- Права функций: SECURITY DEFINER + search_path, execute только service_role
-- (по образцу 179).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.notify_agent_run_failed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $$
DECLARE
  v_task public.tasks%ROWTYPE;
BEGIN
  IF NEW.status IS DISTINCT FROM 'failed' OR OLD.status IS NOT DISTINCT FROM 'failed' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_task
    FROM public.tasks
   WHERE id = NEW.task_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF v_task."column" = 'done'
     OR COALESCE(v_task.needs_human, false) = true
     OR COALESCE(v_task.metadata->>'dispatch_blocked', 'false') = 'true'
     OR v_task.active_claim_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.dispatch_outbox
     WHERE task_id = NEW.task_id AND status = 'pending'
  ) THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.enrichment_queue
     WHERE type = 'bot_notify'
       AND status IN ('pending', 'processing')
       AND payload->>'alert_type' = 'failed'
       AND payload->>'task_id' = NEW.task_id::text
  ) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.enrichment_queue (workspace_id, type, payload)
  VALUES (
    NEW.workspace_id,
    'bot_notify',
    jsonb_build_object(
      'workspace_id', NEW.workspace_id,
      'alert_type',   'failed',
      'task_id',      NEW.task_id,
      'run_id',       NEW.id,
      'full_id',      public.task_full_id(NEW.task_id),
      'error_code',   NEW.error_code,
      'error_text',   NEW.error_text
    )
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_run_failed_notify ON public.agent_runs;
CREATE TRIGGER trg_agent_run_failed_notify
AFTER UPDATE OF status ON public.agent_runs
FOR EACH ROW EXECUTE FUNCTION public.notify_agent_run_failed();

REVOKE EXECUTE ON FUNCTION public.notify_agent_run_failed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notify_agent_run_failed() TO service_role;
COMMENT ON FUNCTION public.notify_agent_run_failed() IS
  '214: agent_runs.status -> failed. Ставит bot_notify(alert_type=failed), если реакция человека нужна (не done/escalated/stopped, нет активного claim и pending dispatch_outbox).';

CREATE OR REPLACE FUNCTION public.notify_task_stopped()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $$
DECLARE
  v_exec uuid;
  v_stopped_by text;
  v_stop_reason text;
BEGIN
  IF COALESCE(OLD.metadata->>'dispatch_blocked', 'false') = 'true' THEN
    RETURN NEW;
  END IF;
  IF COALESCE(NEW.metadata->>'dispatch_blocked', 'false') <> 'true' THEN
    RETURN NEW;
  END IF;
  IF NEW."column" = 'done' OR NEW.active_claim_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.enrichment_queue
     WHERE type = 'bot_notify'
       AND status IN ('pending', 'processing')
       AND payload->>'alert_type' = 'stopped'
       AND payload->>'task_id' = NEW.id::text
  ) THEN
    RETURN NEW;
  END IF;

  SELECT e.id INTO v_exec
    FROM public.task_executions e
   WHERE e.task_id = NEW.id
   ORDER BY e.created_at DESC, e.id DESC
   LIMIT 1;

  v_stopped_by := COALESCE(
    NULLIF(NEW.metadata->>'stopped_by_name', ''),
    NULLIF(NEW.metadata->'checkpoint_decision'->>'actor_name', '')
  );
  v_stop_reason := COALESCE(
    NULLIF(NEW.metadata->>'stop_reason', ''),
    NULLIF(NEW.metadata->'checkpoint_decision'->>'comment', '')
  );

  INSERT INTO public.enrichment_queue (workspace_id, type, payload)
  VALUES (
    NEW.workspace_id,
    'bot_notify',
    jsonb_build_object(
      'workspace_id',  NEW.workspace_id,
      'alert_type',    'stopped',
      'task_id',       NEW.id,
      'execution_id',  v_exec,
      'full_id',       public.task_full_id(NEW.id),
      'stopped_by_name', v_stopped_by,
      'stop_reason',   v_stop_reason
    )
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_stopped_notify ON public.tasks;
CREATE TRIGGER trg_task_stopped_notify
AFTER UPDATE OF metadata, "column" ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.notify_task_stopped();

REVOKE EXECUTE ON FUNCTION public.notify_task_stopped() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notify_task_stopped() TO service_role;
COMMENT ON FUNCTION public.notify_task_stopped() IS
  '214: tasks.metadata.dispatch_blocked стал true (ops_cancel / checkpoint stop) -> bot_notify(alert_type=stopped) с последним execution_id.';

CREATE OR REPLACE FUNCTION public.operator_retry_failed_task(
  p_workspace_id    uuid,
  p_task_id         uuid,
  p_actor_worker_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_task public.tasks%ROWTYPE;
  v_actor public.workers%ROWTYPE;
  v_agent_name text;
  v_dispatch_created int := 0;
  v_already_queued boolean := false;
  v_now timestamptz := now();
  v_new_version int;
BEGIN
  IF p_workspace_id IS NULL OR p_task_id IS NULL OR p_actor_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'workspace, task and actor worker are required.');
  END IF;

  SELECT * INTO v_actor
    FROM public.workers
   WHERE id = p_actor_worker_id
     AND workspace_id = p_workspace_id
     AND type = 'human'
     AND is_active = true
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN public.ops_error('forbidden', 'active human workspace worker not found.');
  END IF;

  SELECT * INTO v_task
    FROM public.tasks
   WHERE id = p_task_id
     AND workspace_id = p_workspace_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN public.ops_error('task_not_found', 'task not found.');
  END IF;

  IF v_task."column" = 'done' THEN
    RETURN public.ops_error('task_done', 'completed task cannot be retried.');
  END IF;
  IF COALESCE(v_task.needs_human, false) = true THEN
    RETURN public.ops_error('item_not_current', 'task is escalated; use escalation answer/retry.');
  END IF;
  IF COALESCE(v_task.metadata->>'dispatch_blocked', 'false') = 'true' THEN
    RETURN public.ops_error('item_not_current', 'task is stopped; resume it instead.');
  END IF;
  IF v_task.active_claim_id IS NOT NULL THEN
    RETURN public.ops_error('task_already_claimed', 'task already has an open execution.');
  END IF;
  IF COALESCE(v_task.is_blocked, false) = true THEN
    RETURN public.ops_error('task_blocked', 'task blockers must be resolved before retry.');
  END IF;

  SELECT w.display_name INTO v_agent_name
    FROM public.workers w
   WHERE w.id = v_task.assigned_to
     AND w.workspace_id = p_workspace_id
     AND w.type = 'agent'
     AND w.is_active = true
   LIMIT 1;
  IF v_agent_name IS NULL OR btrim(v_agent_name) = '' THEN
    RETURN public.ops_error('agent_not_assigned', 'task is not assigned to an active agent.');
  END IF;

  INSERT INTO public.dispatch_outbox (workspace_id, task_id, agent_name, attempt, payload)
  VALUES (
    p_workspace_id,
    p_task_id,
    v_agent_name,
    1,
    jsonb_build_object(
      'source', 'failed_retry',
      'actor_worker_id', v_actor.id
    )
  )
  ON CONFLICT (task_id) WHERE status = 'pending' DO NOTHING;
  GET DIAGNOSTICS v_dispatch_created = ROW_COUNT;
  v_already_queued := (v_dispatch_created = 0);

  INSERT INTO public.attention_item_state (
    workspace_id, item_kind, item_ref, processed_at, processed_by, updated_at
  )
  SELECT p_workspace_id, 'failed', r.id, v_now, v_actor.id, v_now
    FROM public.agent_runs r
   WHERE r.workspace_id = p_workspace_id
     AND r.task_id = p_task_id
     AND r.status = 'failed'
  ON CONFLICT (workspace_id, item_kind, item_ref)
  DO UPDATE SET
    processed_at = EXCLUDED.processed_at,
    processed_by = EXCLUDED.processed_by,
    updated_at = EXCLUDED.updated_at;

  INSERT INTO public.task_comments (
    workspace_id, task_id, author_id, author_name, author_type, body, source
  ) VALUES (
    p_workspace_id,
    p_task_id,
    v_actor.id,
    v_actor.display_name,
    'human',
    'Запущена повторная попытка выполнения задачи.',
    'system'
  );

  UPDATE public.tasks
     SET updated_at = v_now
   WHERE id = p_task_id
   RETURNING version INTO v_new_version;

  RETURN jsonb_build_object(
    'success', true,
    'task_id', p_task_id,
    'version', v_new_version,
    'retry_started', v_dispatch_created > 0,
    'dispatch_created', v_dispatch_created > 0,
    'already_queued', v_already_queued
  );
END;
$$;

REVOKE ALL ON FUNCTION public.operator_retry_failed_task(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operator_retry_failed_task(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.operator_retry_failed_task(uuid, uuid, uuid) IS
  '214: повтор failed-прогона без эскалации — ставит dispatch_outbox attempt=1 активному агенту, помечает failed-прогоны processed в attention_item_state, пишет системный комментарий. Идемпотентно при уже pending outbox.';
