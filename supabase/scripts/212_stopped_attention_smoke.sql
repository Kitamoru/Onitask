-- ============================================================================
-- 212_stopped_attention_smoke.sql — дымовой прогон stopped_tasks / resume.
-- ЗАПУСК: psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/scripts/212_stopped_attention_smoke.sql
-- или одним execute_sql. Ожидаемый вывод: ERROR: SMOKE_RESULT=PASS.
-- Все изменения откатываются исключением в конце DO-блока.
-- ============================================================================

DO $smoke$
DECLARE
  v_ws uuid;
  v_actor public.workers%ROWTYPE;
  v_agent_name text := 'smoke_212_' || replace(gen_random_uuid()::text, '-', '');
  v_agent_worker uuid;
  v_task uuid;
  v_exec uuid;
  v_res jsonb;
  v_bundle jsonb;
  v_telegram bigint;
  v_view_count int;
  v_view_resume text;
  v_view_available boolean;
  v_col text;
  v_assigned uuid;
  v_blocked text;
  v_resumed text;
  v_outbox_status text;
  v_comment_count int;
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

  -- Push-триггер делает http_post в Edge Function; в дымовом прогоне он не
  -- нужен. DDL откатится вместе с исключением в конце блока.
  EXECUTE 'ALTER TABLE public.dispatch_outbox DISABLE TRIGGER trg_agent_dispatch_push';

  v_agent_worker := public.ops_ensure_worker(v_ws, v_agent_name);
  IF v_agent_worker IS NULL THEN
    RAISE EXCEPTION 'SMOKE_RESULT=SKIP (ops_ensure_worker вернул NULL)';
  END IF;

  INSERT INTO public.agent_connectors (
    workspace_id, agent_name, worker_id, base_url, autonomy, is_active, is_paused, created_by
  ) VALUES (
    v_ws, v_agent_name, v_agent_worker, 'https://smoke.invalid', 'tasks', true, false, v_actor.id
  );

  INSERT INTO public.tasks (workspace_id, title, "column", assigned_to, created_by)
  VALUES (v_ws, 'smoke 212 stopped task', 'in_progress', v_agent_worker, v_actor.id)
  RETURNING id INTO v_task;

  INSERT INTO public.task_executions (
    task_id, workspace_id, agent_name, runtime_id, status, attempt, expires_at
  ) VALUES (
    v_task, v_ws, v_agent_name, gen_random_uuid(), 'open', 1, now() + interval '20 minutes'
  ) RETURNING id INTO v_exec;

  UPDATE public.tasks SET active_claim_id = v_exec WHERE id = v_task;

  v_res := public.ops_cancel(v_exec, v_actor.id, 'smoke 212 stop');
  IF (v_res->>'success')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: ops_cancel: %', v_res;
  END IF;

  -- 1. Вьюха: остановленная задача видна, исходный агент доступен.
  SELECT count(*), max(resume_agent_name), bool_or(resume_available)
    INTO v_view_count, v_view_resume, v_view_available
    FROM public.stopped_tasks
   WHERE task_id = v_task;
  IF v_view_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: stopped_tasks count=%', v_view_count;
  END IF;
  IF v_view_resume IS DISTINCT FROM v_agent_name OR v_view_available IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: view resume=% available=% expected=%',
      v_view_resume, v_view_available, v_agent_name;
  END IF;

  -- 2. Бандл очереди содержит stopped-строку и задачу для релевантности.
  SELECT p.telegram_id INTO v_telegram
    FROM public.profiles p
   WHERE p.id::text = v_actor.source_id
   LIMIT 1;
  IF v_telegram IS NOT NULL THEN
    v_bundle := public.get_attention_bundle(v_telegram, ARRAY[v_ws]);
    IF NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(v_bundle->'sources'->'stopped', '[]'::jsonb)) e
      WHERE e->>'task_id' = v_task::text
        AND e->>'execution_id' = v_exec::text
        AND (e->>'resume_available')::boolean IS TRUE
    ) THEN
      RAISE EXCEPTION 'FAIL: bundle missing stopped row: %', v_bundle->'sources'->'stopped';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(v_bundle->'sources'->'tasks', '[]'::jsonb)) t
      WHERE t->>'id' = v_task::text
    ) THEN
      RAISE EXCEPTION 'FAIL: bundle missing task for stopped item';
    END IF;
  END IF;

  -- 3. «Продолжить»: метка снята, назначен исходный агент, outbox pending.
  v_res := public.operator_resume_stopped_task(v_ws, v_task, v_actor.id);
  IF (v_res->>'success')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: resume result: %', v_res;
  END IF;
  IF (v_res->>'target_agent_name') IS DISTINCT FROM v_agent_name
     OR (v_res->>'resumed_original')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: resume target: %', v_res;
  END IF;

  SELECT "column", assigned_to, metadata->>'dispatch_blocked', metadata->>'resumed_by_name'
    INTO v_col, v_assigned, v_blocked, v_resumed
    FROM public.tasks
   WHERE id = v_task;
  IF v_col <> 'backlog'
     OR v_assigned IS DISTINCT FROM v_agent_worker
     OR v_blocked IS NOT NULL
     OR v_resumed IS DISTINCT FROM v_actor.display_name THEN
    RAISE EXCEPTION 'FAIL: task after resume col=% assigned=% blocked=% resumed_by=%',
      v_col, v_assigned, v_blocked, v_resumed;
  END IF;

  SELECT status INTO v_outbox_status
    FROM public.dispatch_outbox
   WHERE task_id = v_task AND status = 'pending'
   ORDER BY created_at DESC
   LIMIT 1;
  IF v_outbox_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'FAIL: no pending outbox after resume';
  END IF;

  SELECT count(*) INTO v_comment_count
    FROM public.task_comments
   WHERE task_id = v_task AND source = 'system' AND body LIKE 'Выполнение возобновлено%';
  IF v_comment_count < 1 THEN
    RAISE EXCEPTION 'FAIL: no resume system comment';
  END IF;

  SELECT count(*) INTO v_view_count FROM public.stopped_tasks WHERE task_id = v_task;
  IF v_view_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: stopped_tasks still has task after resume';
  END IF;

  -- 4. Нет доступных агентов → no_available_agent и неактивная кнопка.
  INSERT INTO public.task_executions (
    task_id, workspace_id, agent_name, runtime_id, status, attempt, expires_at
  ) VALUES (
    v_task, v_ws, v_agent_name, gen_random_uuid(), 'open', 2, now() + interval '20 minutes'
  ) RETURNING id INTO v_exec;
  UPDATE public.tasks
     SET active_claim_id = v_exec, "column" = 'in_progress', assigned_to = v_agent_worker
   WHERE id = v_task;

  v_res := public.ops_cancel(v_exec, v_actor.id, 'smoke 212 stop 2');
  IF (v_res->>'success')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: ops_cancel 2: %', v_res;
  END IF;

  UPDATE public.agent_connectors
     SET is_paused = true
   WHERE workspace_id = v_ws AND revoked_at IS NULL;

  SELECT resume_available INTO v_view_available
    FROM public.stopped_tasks WHERE task_id = v_task;
  IF v_view_available IS NOT FALSE THEN
    RAISE EXCEPTION 'FAIL: resume_available should be false without active connectors';
  END IF;

  v_res := public.operator_resume_stopped_task(v_ws, v_task, v_actor.id);
  IF COALESCE(v_res->'error'->>'code', v_res->>'error') IS DISTINCT FROM 'no_available_agent' THEN
    RAISE EXCEPTION 'FAIL: expected no_available_agent, got %', v_res;
  END IF;

  RAISE EXCEPTION 'SMOKE_RESULT=PASS';
END;
$smoke$;
