-- ============================================================================
-- 211_ops_cancel.sql
-- onitask · ONIT-86: остановка выполнения агента человеком (ops_cancel)
--
-- Что делает:
--   1) расширяет task_executions.status: + 'cancelled';
--   2) RPC ops_cancel(p_execution_id, p_actor_worker_id, p_reason):
--      только активный human-воркер воркспейса (автор задачи, исполнитель или
--      owner/admin). Закрывает execution как cancelled, снимает active_claim_id,
--      возвращает задачу в backlog с assigned_to = NULL, ставит
--      metadata.dispatch_blocked = true (очередь не выдаст задачу агенту, пока
--      человек не снимет метку), отменяет pending-строки dispatch_outbox,
--      пишет системный комментарий и событие agent_events(tool='human_stop').
--      Идемпотентно: повторный вызов по уже отменённому execution → success.
--   3) agent_events_tool_check: + 'human_stop';
--   4) ops_lease: не выдаёт pending outbox, если у задачи dispatch_blocked.
--
-- Инварианты: ops_terminal после отмены возвращает stale_claim (claim снят),
-- ops_heartbeat — stale_claim (execution не open), reaper видит только
-- status='open' и отменённое не трогает/не увеличивает attempt.
-- ============================================================================

-- 1. Статус cancelled --------------------------------------------------------
ALTER TABLE public.task_executions
  DROP CONSTRAINT IF EXISTS task_executions_status_check;

ALTER TABLE public.task_executions
  ADD CONSTRAINT task_executions_status_check
  CHECK (status = ANY (ARRAY['open'::text, 'closed'::text, 'expired'::text, 'cancelled'::text]));

-- 2. agent_events_tool_check: + human_stop ----------------------------------
ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    'create_task', 'create_tasks', 'update_task', 'update_tasks',
    'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'add_relation', 'remove_relation', 'add_comment',
    'complete_subtask',
    'send_message_to_chat', 'bot_command',
    'attach_task_file', 'update_doc_section',
    'submit_result', 'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
    'web_search', 'web_fetch', 'generate_image', 'convert_pdf_to_docx',
    'human_checkpoint_continue', 'human_checkpoint_accept',
    'human_checkpoint_return', 'human_checkpoint_stop', 'human_unblock',
    'human_stop',
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]::text[]));

-- 3. ops_cancel --------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ops_cancel(
  p_execution_id    uuid,
  p_actor_worker_id uuid,
  p_reason          text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_exec public.task_executions%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_actor public.workers%ROWTYPE;
  v_reason text := NULLIF(left(btrim(COALESCE(p_reason, '')), 500), '');
  v_now timestamptz := now();
  v_new_version integer;
  v_dispatch_cancelled integer := 0;
BEGIN
  IF p_execution_id IS NULL OR p_actor_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'execution and actor worker are required.');
  END IF;

  SELECT * INTO v_exec
    FROM public.task_executions
   WHERE id = p_execution_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN public.ops_error('execution_not_found', 'execution not found.');
  END IF;

  SELECT * INTO v_task
    FROM public.tasks
   WHERE id = v_exec.task_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN public.ops_error('task_not_found', 'task not found.');
  END IF;

  SELECT * INTO v_actor
    FROM public.workers
   WHERE id = p_actor_worker_id
     AND workspace_id = v_exec.workspace_id
     AND type = 'human'
     AND is_active = true
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN public.ops_error('forbidden', 'active human workspace worker not found.');
  END IF;

  IF v_actor.id IS DISTINCT FROM v_task.created_by
     AND v_actor.id IS DISTINCT FROM v_task.assigned_to
     AND COALESCE(v_actor.role, '') NOT IN ('owner', 'admin') THEN
    RETURN public.ops_error('forbidden', 'only task author, assignee or workspace admin can stop the task.');
  END IF;

  -- Идемпотентность: повтор по уже отменённому execution.
  IF v_exec.status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'success', true,
      'execution_id', p_execution_id,
      'task_id', v_task.id,
      'task_version', v_task.version,
      'task_status', v_task."column",
      'dispatch_cancelled', 0,
      'already_cancelled', true
    );
  END IF;

  IF v_exec.status <> 'open' THEN
    RETURN public.ops_error('claim_closed', 'execution is not open.');
  END IF;

  IF v_task.active_claim_id IS NOT NULL
     AND v_task.active_claim_id IS DISTINCT FROM p_execution_id THEN
    RETURN public.ops_error('stale_claim', 'task is claimed by another execution.');
  END IF;

  PERFORM set_config('onitask.ops_mutation', '1', true);

  UPDATE public.task_executions
     SET status = 'cancelled',
         summary = COALESCE(v_reason, 'human_stop'),
         metadata = COALESCE(metadata, '{}'::jsonb) ||
           jsonb_build_object(
             'cancel_reason', v_reason,
             'cancelled_by_worker_id', v_actor.id,
             'cancelled_by_name', v_actor.display_name,
             'cancelled_at', v_now
           ),
         closed_at = v_now
   WHERE id = p_execution_id;

  -- Снимаем pending-строки очереди, чтобы задача не была выдана повторно.
  UPDATE public.dispatch_outbox
     SET status = 'failed',
         error = 'cancelled_by_human'
   WHERE task_id = v_task.id
     AND status = 'pending';
  GET DIAGNOSTICS v_dispatch_cancelled = ROW_COUNT;

  UPDATE public.tasks
     SET "column" = 'backlog',
         assigned_to = NULL,
         active_claim_id = NULL,
         moved_to_column_at = v_now,
         needs_human = false,
         escalation_reason = NULL,
         metadata = (COALESCE(metadata, '{}'::jsonb)
           - 'suggested_action'
           - 'nack_reason'
           - 'nack_detail'
           - 'max_attempts_exceeded')
           || jsonb_build_object(
             'dispatch_blocked', true,
             'stopped_by_worker_id', v_actor.id,
             'stopped_by_name', v_actor.display_name,
             'stopped_at', v_now,
             'stop_reason', v_reason
           ),
         updated_at = v_now
   WHERE id = v_task.id
   RETURNING version INTO v_new_version;

  -- Актор перемещения в истории (HIST-ACTOR): ключ (task_id, task_version).
  UPDATE public.task_column_history
     SET moved_by = v_actor.id
   WHERE task_id = v_task.id
     AND task_version = v_new_version;

  INSERT INTO public.task_comments (
    workspace_id, task_id, author_id, author_name, author_type, body, source
  ) VALUES (
    v_exec.workspace_id,
    v_task.id,
    v_actor.id,
    v_actor.display_name,
    'human',
    'Выполнение остановлено человеком' ||
      CASE WHEN v_reason IS NOT NULL THEN ': ' || v_reason ELSE '.' END,
    'system'
  );

  INSERT INTO public.agent_events (
    workspace_id, agent_name, tool, task_id, summary, metadata, state_before
  ) VALUES (
    v_exec.workspace_id,
    v_exec.agent_name,
    'human_stop',
    v_task.id,
    COALESCE(v_reason, 'human_stop'),
    jsonb_build_object(
      'execution_id', p_execution_id,
      'actor_worker_id', v_actor.id,
      'actor_name', v_actor.display_name,
      'reason', v_reason,
      'dispatch_cancelled', v_dispatch_cancelled,
      'task_status', 'backlog'
    ),
    jsonb_build_object(
      'task_version_before', v_task.version,
      'column_before', v_task."column",
      'assigned_to_before', v_task.assigned_to,
      'active_claim_id_before', v_task.active_claim_id,
      'execution_status_before', 'open'
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'execution_id', p_execution_id,
    'task_id', v_task.id,
    'task_version', v_new_version,
    'task_status', 'backlog',
    'dispatch_cancelled', v_dispatch_cancelled,
    'already_cancelled', false,
    'actor_name', v_actor.display_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ops_cancel(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_cancel(uuid, uuid, text) TO service_role;

COMMENT ON FUNCTION public.ops_cancel(uuid, uuid, text) IS
  'ONIT-86: человек останавливает выполнение агента. execution → cancelled, active_claim_id=NULL, задача → backlog/assigned_to=NULL, metadata.dispatch_blocked=true, outbox cancelled, agent_events human_stop. Идемпотентно.';

-- 4. ops_lease: не выдавать задачи с dispatch_blocked ------------------------
CREATE OR REPLACE FUNCTION public.ops_lease(
  p_workspace_id uuid,
  p_agent_name   text,
  p_runtime_id   uuid,
  p_limit        int DEFAULT 1
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_worker_id   uuid;
  v_outbox_id   uuid;
  v_task_id     uuid;
  v_attempt     int;
  v_exec_id     uuid;
  v_task_ver    int;
  v_lease_exp   timestamptz;
  v_receipt     text;
BEGIN
  IF p_limit IS NULL OR p_limit <= 0 OR p_limit > 1 THEN
    RETURN public.ops_error('invalid_request', 'lease limit must be 1 (0.9).');
  END IF;

  v_worker_id := public.ops_ensure_worker(p_workspace_id, p_agent_name);
  IF v_worker_id IS NULL THEN
    RETURN public.ops_error('agent_not_allowed', 'agent worker could not be resolved.');
  END IF;

  SELECT o.id, o.task_id, o.attempt
    INTO v_outbox_id, v_task_id, v_attempt
  FROM public.dispatch_outbox o
  WHERE o.workspace_id = p_workspace_id
    AND o.agent_name = p_agent_name
    AND o.status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM public.tasks tk
      WHERE tk.id = o.task_id
        AND COALESCE(tk.metadata->>'dispatch_blocked', 'false') = 'true'
    )
  ORDER BY o.created_at
  LIMIT 1
  FOR UPDATE OF o SKIP LOCKED;

  IF v_outbox_id IS NULL THEN
    RETURN jsonb_build_object('job', NULL::jsonb);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.tasks
    WHERE id = v_task_id AND active_claim_id IS NOT NULL
  ) THEN
    RETURN public.ops_error('task_already_claimed', 'task already has an open execution.');
  END IF;

  v_lease_exp := now() + interval '20 minutes';

  INSERT INTO public.task_executions (
    task_id, workspace_id, agent_name, runtime_id, status, attempt, expires_at
  ) VALUES (
    v_task_id, p_workspace_id, p_agent_name, p_runtime_id, 'open', v_attempt, v_lease_exp
  )
  RETURNING id INTO v_exec_id;

  PERFORM set_config('onitask.ops_mutation', '1', true);

  UPDATE public.tasks
  SET "column" = 'in_progress',
      assigned_to = CASE WHEN assigned_to IS NULL THEN v_worker_id ELSE assigned_to END,
      active_claim_id = v_exec_id,
      moved_to_column_at = now()
  WHERE id = v_task_id
  RETURNING version INTO v_task_ver;

  UPDATE public.dispatch_outbox
  SET status = 'published', published_at = now()
  WHERE id = v_outbox_id;

  v_receipt := 'rcpt_' || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.dispatch_receipts (receipt, execution_id, outbox_id, workspace_id)
  VALUES (v_receipt, v_exec_id, v_outbox_id, p_workspace_id);

  RETURN jsonb_build_object('job', jsonb_build_object(
    'execution_id', v_exec_id,
    'task_id', v_task_id,
    'workspace_id', p_workspace_id,
    'agent_name', p_agent_name,
    'runtime_id', p_runtime_id,
    'attempt', v_attempt,
    'task_version', v_task_ver,
    'lease_expires_at', v_lease_exp,
    'heartbeat_interval_seconds', 60,
    'receipt', v_receipt
  ));
END;
$$;
