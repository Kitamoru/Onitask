-- ============================================================================
-- 166_operator_answer_and_handoff.sql
-- ONIT-84: ответ человека на эскалацию и передача задачи человеку.
--
-- 1. operator_retry_escalation получает p_answer (DEFAULT NULL):
--    * ответ пишется комментарием в задачу (source='twa', автор — человек);
--    * тот же текст кладётся в tasks.metadata.operator_answer, потому что
--      MCP-агенты читают get_task_context (там комментариев нет), а
--      hosted-runtime читает и комментарии, и metadata;
--    * replay остаётся no-op: повторный вызов ответ не дублирует.
-- 2. operator_handoff_to_human — атомарная передача задачи человеку:
--    открытый claim запрещён (сначала остановка, ONIT-86), pending-строки
--    dispatch_outbox снимаются, чтобы агент не забрал задачу после передачи.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Ответ на эскалацию
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.operator_retry_escalation(uuid, uuid, uuid);

CREATE OR REPLACE FUNCTION public.operator_retry_escalation(
  p_workspace_id uuid,
  p_task_id uuid,
  p_actor_worker_id uuid,
  p_answer text DEFAULT NULL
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
  v_dispatch_created boolean := false;
  v_new_version integer;
  v_answer text;
BEGIN
  IF p_workspace_id IS NULL OR p_task_id IS NULL OR p_actor_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'workspace, task and actor worker are required.');
  END IF;

  v_answer := NULLIF(btrim(COALESCE(p_answer, '')), '');
  IF v_answer IS NOT NULL AND char_length(v_answer) > 2000 THEN
    RETURN public.ops_error('invalid_request', 'answer must be at most 2000 characters.');
  END IF;

  SELECT *
    INTO v_actor
    FROM public.workers
   WHERE id = p_actor_worker_id
     AND workspace_id = p_workspace_id
     AND is_active = true
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN public.ops_error('forbidden', 'active workspace worker not found.');
  END IF;

  SELECT *
    INTO v_task
    FROM public.tasks
   WHERE id = p_task_id
     AND workspace_id = p_workspace_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN public.ops_error('task_not_found', 'task not found in workspace.');
  END IF;

  -- Safe idempotent replay: the first request already cleared the escalation.
  -- Ответ повторно не пишется — иначе дубль комментария на каждый ретрай.
  IF v_task.needs_human = false THEN
    RETURN jsonb_build_object(
      'success', true,
      'task_id', v_task.id,
      'needs_human', false,
      'escalation_reason', NULL,
      'is_blocked', v_task.is_blocked,
      'version', v_task.version,
      'updated_at', v_task.updated_at,
      'retry_started', false,
      'dispatch_created', false,
      'answer_saved', false,
      'already_resolved', true
    );
  END IF;

  IF v_task."column" = 'done' THEN
    RETURN public.ops_error('task_done', 'completed task cannot be retried.');
  END IF;

  IF v_task.is_blocked THEN
    RETURN public.ops_error('task_blocked', 'task blockers must be resolved before retry.');
  END IF;

  IF v_task.active_claim_id IS NOT NULL THEN
    RETURN public.ops_error('task_already_claimed', 'task already has an open execution.');
  END IF;

  SELECT substring(w.source_id FROM 8)
    INTO v_agent_name
    FROM public.workers w
   WHERE w.id = v_task.assigned_to
     AND w.workspace_id = p_workspace_id
     AND w.type = 'agent'
     AND w.is_active = true
     AND w.source_id LIKE 'agent::%'
   LIMIT 1;

  IF v_agent_name IS NULL THEN
    RETURN public.ops_error('agent_not_assigned', 'task is not assigned to an active agent.');
  END IF;

  -- Resolution notification intentionally fires on true -> false.
  UPDATE public.tasks
     SET needs_human = false,
         escalation_reason = NULL,
         metadata = (COALESCE(metadata, '{}'::jsonb)
           - 'suggested_action'
           - 'nack_reason'
           - 'nack_detail'
           - 'max_attempts_exceeded')
           || CASE
                WHEN v_answer IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object(
                  'operator_answer', v_answer,
                  'operator_answer_at', to_jsonb(now())
                )
              END,
         updated_at = now()
   WHERE id = p_task_id
   RETURNING version INTO v_new_version;

  IF v_answer IS NOT NULL THEN
    INSERT INTO public.task_comments (
      workspace_id, task_id, author_id, author_name, author_type, body, source
    ) VALUES (
      p_workspace_id,
      p_task_id,
      v_actor.id,
      v_actor.display_name,
      'human',
      v_answer,
      'twa'
    );
  END IF;

  INSERT INTO public.task_comments (
    workspace_id, task_id, author_id, author_name, author_type, body, source
  ) VALUES (
    p_workspace_id,
    p_task_id,
    v_actor.id,
    v_actor.display_name,
    'human',
    'Эскалация снята: запущена новая попытка выполнения задачи.',
    'system'
  );

  -- dispatch_created = строка реально создана. ON CONFLICT DO NOTHING отрабатывает
  -- вхолостую, если pending-строка уже есть — её создаёт trg_dispatch_outbox_on_assign
  -- при назначении агента, поэтому флаг бывает false и при успешном retry.
  INSERT INTO public.dispatch_outbox (
    workspace_id, task_id, agent_name, attempt, payload
  ) VALUES (
    p_workspace_id,
    p_task_id,
    v_agent_name,
    1,
    jsonb_build_object(
      'source', 'operator_retry_escalation',
      'actor_worker_id', v_actor.id,
      'previous_escalation_reason', v_task.escalation_reason
    )
    || CASE
         WHEN v_answer IS NULL THEN '{}'::jsonb
         ELSE jsonb_build_object('operator_answer', v_answer)
       END
  )
  ON CONFLICT (task_id) WHERE status = 'pending' DO NOTHING;

  GET DIAGNOSTICS v_dispatch_created = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'task_id', v_task.id,
    'needs_human', false,
    'escalation_reason', NULL,
    'is_blocked', false,
    'version', v_new_version,
    'updated_at', to_jsonb(now()),
    'retry_started', true,
    'dispatch_created', v_dispatch_created,
    'answer_saved', v_answer IS NOT NULL,
    'already_resolved', false
  );
END;
$$;

COMMENT ON FUNCTION public.operator_retry_escalation(uuid, uuid, uuid, text) IS
  'AGENT-03 + ONIT-84: atomically clears an AI escalation and queues attempt=1 for the currently assigned active agent. Optional p_answer is stored as a human comment and in tasks.metadata.operator_answer so both hosted and MCP agents see it on the next attempt.';

REVOKE ALL ON FUNCTION public.operator_retry_escalation(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operator_retry_escalation(uuid, uuid, uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Передача задачи человеку
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.operator_handoff_to_human(
  p_workspace_id uuid,
  p_task_id uuid,
  p_actor_worker_id uuid,
  p_target_worker_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_task public.tasks%ROWTYPE;
  v_actor public.workers%ROWTYPE;
  v_target public.workers%ROWTYPE;
  v_new_version integer;
  v_cancelled integer := 0;
BEGIN
  IF p_workspace_id IS NULL OR p_task_id IS NULL
     OR p_actor_worker_id IS NULL OR p_target_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'workspace, task, actor and target worker are required.');
  END IF;

  SELECT *
    INTO v_actor
    FROM public.workers
   WHERE id = p_actor_worker_id
     AND workspace_id = p_workspace_id
     AND is_active = true
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN public.ops_error('forbidden', 'active workspace worker not found.');
  END IF;

  SELECT *
    INTO v_task
    FROM public.tasks
   WHERE id = p_task_id
     AND workspace_id = p_workspace_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN public.ops_error('task_not_found', 'task not found in workspace.');
  END IF;

  IF v_task."column" = 'done' THEN
    RETURN public.ops_error('task_done', 'completed task cannot be handed off.');
  END IF;

  -- Открытый claim: сначала остановка выполнения (ONIT-86).
  IF v_task.active_claim_id IS NOT NULL THEN
    RETURN public.ops_error('task_already_claimed', 'task has an open execution; stop it first.');
  END IF;

  SELECT *
    INTO v_target
    FROM public.workers
   WHERE id = p_target_worker_id
     AND workspace_id = p_workspace_id
     AND is_active = true
     AND type = 'human'
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN public.ops_error('target_not_found', 'target must be an active human worker of this workspace.');
  END IF;

  -- Идемпотентный повтор: задача уже у этого человека и эскалация снята.
  IF v_task.assigned_to = v_target.id AND v_task.needs_human = false THEN
    RETURN jsonb_build_object(
      'success', true,
      'task_id', v_task.id,
      'assigned_to', v_target.id,
      'assigned_to_name', v_target.display_name,
      'needs_human', false,
      'escalation_reason', NULL,
      'version', v_task.version,
      'updated_at', v_task.updated_at,
      'dispatch_cancelled', 0,
      'already_resolved', true
    );
  END IF;

  UPDATE public.tasks
     SET assigned_to = v_target.id,
         needs_human = false,
         escalation_reason = NULL,
         metadata = COALESCE(metadata, '{}'::jsonb)
           - 'suggested_action'
           - 'nack_reason'
           - 'nack_detail'
           - 'max_attempts_exceeded',
         updated_at = now()
   WHERE id = p_task_id
   RETURNING version INTO v_new_version;

  -- Снять ожидающие строки доставки: агент не должен забрать задачу после передачи.
  UPDATE public.dispatch_outbox
     SET status = 'failed',
         error = 'task handed off to a human'
   WHERE task_id = p_task_id
     AND status = 'pending';

  GET DIAGNOSTICS v_cancelled = ROW_COUNT;

  INSERT INTO public.task_comments (
    workspace_id, task_id, author_id, author_name, author_type, body, source
  ) VALUES (
    p_workspace_id,
    p_task_id,
    v_actor.id,
    v_actor.display_name,
    'human',
    'Задача передана человеку: ' || v_target.display_name || '. Агент снят.',
    'system'
  );

  RETURN jsonb_build_object(
    'success', true,
    'task_id', v_task.id,
    'assigned_to', v_target.id,
    'assigned_to_name', v_target.display_name,
    'needs_human', false,
    'escalation_reason', NULL,
    'version', v_new_version,
    'updated_at', to_jsonb(now()),
    'dispatch_cancelled', v_cancelled,
    'already_resolved', false
  );
END;
$$;

COMMENT ON FUNCTION public.operator_handoff_to_human(uuid, uuid, uuid, uuid) IS
  'ONIT-84: atomically hands an escalated task to an active human worker of the same workspace, clears the escalation and cancels pending dispatch rows. Refuses while an execution claim is open (stop it first).';

REVOKE ALL ON FUNCTION public.operator_handoff_to_human(uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operator_handoff_to_human(uuid, uuid, uuid, uuid)
  TO service_role;
