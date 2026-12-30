-- ============================================================================
-- 211_ops_cancel_smoke.sql — дымовой прогон ops_cancel с откатом.
-- ЗАПУСК: psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/scripts/211_ops_cancel_smoke.sql
-- или одним execute_sql. Ожидаемый вывод: ERROR: SMOKE_RESULT=PASS.
-- ============================================================================

DO $smoke$
DECLARE
  v_ws uuid;
  v_actor public.workers%ROWTYPE;
  v_agent_name text := 'smoke_211_agent';
  v_agent_worker uuid;
  v_task uuid;
  v_exec uuid;
  v_outbox uuid;
  v_version_before int;
  v_version_after int;
  v_res jsonb;
  v_res2 jsonb;
  v_status text;
  v_col text;
  v_assigned uuid;
  v_claim uuid;
  v_blocked text;
  v_outbox_status text;
  v_outbox_error text;
  v_event_count int;
  v_comment_count int;
  v_moved_by uuid;
  v_heartbeat jsonb;
  v_lease jsonb;
BEGIN
  SELECT * INTO v_actor
    FROM public.workers
   WHERE type = 'human' AND is_active = true AND role IN ('owner', 'admin')
   ORDER BY created_at NULLS LAST
   LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SMOKE_RESULT=SKIP (нет активного human owner/admin)';
  END IF;
  v_ws := v_actor.workspace_id;

  v_agent_worker := public.ops_ensure_worker(v_ws, v_agent_name);
  IF v_agent_worker IS NULL THEN
    RAISE EXCEPTION 'SMOKE_RESULT=SKIP (ops_ensure_worker вернул NULL)';
  END IF;

  INSERT INTO public.tasks (workspace_id, title, "column", assigned_to, created_by)
  VALUES (v_ws, 'smoke 211 cancel task', 'in_progress', v_agent_worker, v_actor.id)
  RETURNING id, version INTO v_task, v_version_before;

  INSERT INTO public.task_executions (
    task_id, workspace_id, agent_name, runtime_id, status, attempt, expires_at
  ) VALUES (
    v_task, v_ws, v_agent_name, gen_random_uuid(), 'open', 1, now() + interval '20 minutes'
  ) RETURNING id INTO v_exec;

  UPDATE public.tasks SET active_claim_id = v_exec WHERE id = v_task;
  SELECT version INTO v_version_before FROM public.tasks WHERE id = v_task;

  -- Назначение задачи агенту уже могло создать pending-строку outbox (триггер).
  SELECT id INTO v_outbox
    FROM public.dispatch_outbox
   WHERE task_id = v_task AND status = 'pending'
   ORDER BY created_at
   LIMIT 1;
  IF v_outbox IS NULL THEN
    INSERT INTO public.dispatch_outbox (workspace_id, task_id, agent_name, attempt, status, payload)
    VALUES (v_ws, v_task, v_agent_name, 2, 'pending', '{}'::jsonb)
    RETURNING id INTO v_outbox;
  END IF;

  v_res := public.ops_cancel(v_exec, v_actor.id, 'smoke stop');
  IF (v_res->>'success')::boolean IS NOT TRUE OR (v_res->>'already_cancelled')::boolean IS TRUE THEN
    RAISE EXCEPTION 'FAIL: ops_cancel result: %', v_res;
  END IF;

  SELECT status INTO v_status FROM public.task_executions WHERE id = v_exec;
  IF v_status <> 'cancelled' THEN
    RAISE EXCEPTION 'FAIL: execution status=%', v_status;
  END IF;

  SELECT "column", assigned_to, active_claim_id, metadata->>'dispatch_blocked', version
    INTO v_col, v_assigned, v_claim, v_blocked, v_version_after
    FROM public.tasks WHERE id = v_task;
  IF v_col <> 'backlog' OR v_assigned IS NOT NULL OR v_claim IS NOT NULL OR v_blocked IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: task state after cancel: col=% assigned=% claim=% blocked=%', v_col, v_assigned, v_claim, v_blocked;
  END IF;
  IF v_version_after <> v_version_before + 1 THEN
    RAISE EXCEPTION 'FAIL: task version expected +1 (% -> %)', v_version_before, v_version_after;
  END IF;

  SELECT status, error INTO v_outbox_status, v_outbox_error FROM public.dispatch_outbox WHERE id = v_outbox;
  IF v_outbox_status <> 'failed' OR v_outbox_error <> 'cancelled_by_human' THEN
    RAISE EXCEPTION 'FAIL: outbox status=% error=%', v_outbox_status, v_outbox_error;
  END IF;

  SELECT count(*) INTO v_event_count FROM public.agent_events WHERE task_id = v_task AND tool = 'human_stop';
  IF v_event_count < 1 THEN RAISE EXCEPTION 'FAIL: no human_stop event'; END IF;

  SELECT count(*) INTO v_comment_count FROM public.task_comments WHERE task_id = v_task AND source = 'system';
  IF v_comment_count < 1 THEN RAISE EXCEPTION 'FAIL: no system comment'; END IF;

  SELECT moved_by INTO v_moved_by FROM public.task_column_history WHERE task_id = v_task AND task_version = v_version_after;
  IF v_moved_by IS DISTINCT FROM v_actor.id THEN
    RAISE EXCEPTION 'FAIL: history moved_by=% expected=%', v_moved_by, v_actor.id;
  END IF;

  v_heartbeat := public.ops_heartbeat(v_exec, (SELECT runtime_id FROM public.task_executions WHERE id = v_exec));
  IF (v_heartbeat->'error'->>'code') IS DISTINCT FROM 'stale_claim' THEN
    RAISE EXCEPTION 'FAIL: heartbeat after cancel: %', v_heartbeat;
  END IF;

  -- Идемпотентность
  v_res2 := public.ops_cancel(v_exec, v_actor.id, 'smoke stop');
  IF (v_res2->>'success')::boolean IS NOT TRUE OR (v_res2->>'already_cancelled')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: idempotent cancel: %', v_res2;
  END IF;

  -- Чужой актор (не существует) → forbidden
  v_res2 := public.ops_cancel(v_exec, gen_random_uuid(), 'hack');
  IF (v_res2->>'error') IS NULL OR ((v_res2->'error'->>'code') <> 'forbidden') THEN
    RAISE EXCEPTION 'FAIL: unauthorized actor: %', v_res2;
  END IF;

  -- ops_lease не должен выдать задачу с dispatch_blocked
  UPDATE public.dispatch_outbox SET status = 'pending', error = NULL WHERE id = v_outbox;
  v_lease := public.ops_lease(v_ws, v_agent_name, gen_random_uuid(), 1);
  IF (v_lease->'job') IS NOT NULL AND (v_lease->'job') <> 'null'::jsonb THEN
    RAISE EXCEPTION 'FAIL: ops_lease выдал blocked-задачу: %', v_lease;
  END IF;

  RAISE EXCEPTION 'SMOKE_RESULT=PASS';
END;
$smoke$;
