-- ============================================================================
-- 203_operator_unblock_task.sql
-- onitask · ONIT-71: человек снимает dispatch_blocked и возвращает задачу в работу.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.operator_unblock_task(
  p_workspace_id uuid,
  p_task_id uuid,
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
  v_new_version integer;
  v_dispatch_rows integer := 0;
  v_now timestamptz := now();
BEGIN
  IF p_workspace_id IS NULL OR p_task_id IS NULL OR p_actor_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'workspace, task and actor worker are required.');
  END IF;

  SELECT * INTO v_actor
    FROM public.workers
   WHERE id = p_actor_worker_id
     AND workspace_id = p_workspace_id
     AND is_active = true
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN public.ops_error('forbidden', 'active workspace worker not found.');
  END IF;

  SELECT * INTO v_task
    FROM public.tasks
   WHERE id = p_task_id
     AND workspace_id = p_workspace_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN public.ops_error('task_not_found', 'task not found in workspace.');
  END IF;
  IF v_task."column" = 'done' THEN
    RETURN public.ops_error('task_done', 'completed task cannot be returned to work.');
  END IF;

  IF COALESCE(v_task.metadata->>'dispatch_blocked', 'false') <> 'true' THEN
    RETURN jsonb_build_object(
      'success', true,
      'task_id', v_task.id,
      'version', v_task.version,
      'updated_at', v_task.updated_at,
      'dispatch_created', false,
      'already_resolved', true
    );
  END IF;
  IF v_task.active_claim_id IS NOT NULL THEN
    RETURN public.ops_error('task_already_claimed', 'task already has an open execution.');
  END IF;

  SELECT substring(w.source_id FROM 8) INTO v_agent_name
    FROM public.workers w
   WHERE w.id = v_task.assigned_to
     AND w.workspace_id = p_workspace_id
     AND w.type = 'agent'
     AND w.is_active = true
     AND w.source_id LIKE 'agent::%'
   LIMIT 1;

  UPDATE public.tasks
     SET metadata = COALESCE(metadata, '{}'::jsonb) - 'dispatch_blocked',
         updated_at = v_now
   WHERE id = p_task_id
   RETURNING version INTO v_new_version;

  IF v_agent_name IS NOT NULL THEN
    INSERT INTO public.dispatch_outbox (
      workspace_id, task_id, agent_name, attempt, payload
    ) VALUES (
      p_workspace_id, p_task_id, v_agent_name, 1,
      jsonb_build_object('source', 'operator_unblock', 'actor_worker_id', v_actor.id)
    )
    ON CONFLICT (task_id) WHERE status = 'pending' DO NOTHING;
    GET DIAGNOSTICS v_dispatch_rows = ROW_COUNT;
  END IF;

  INSERT INTO public.task_comments (
    workspace_id, task_id, author_id, author_name, author_type, body, source
  ) VALUES (
    p_workspace_id, p_task_id, v_actor.id, v_actor.display_name, 'human',
    'Задача разблокирована человеком и возвращена в работу.', 'system'
  );

  INSERT INTO public.agent_events (
    workspace_id, agent_name, tool, task_id, summary, metadata, state_before
  ) VALUES (
    p_workspace_id,
    COALESCE(v_agent_name, 'human'),
    'human_unblock',
    p_task_id,
    'unblock',
    jsonb_build_object(
      'actor_worker_id', v_actor.id,
      'actor_name', v_actor.display_name,
      'dispatch_created', v_dispatch_rows > 0
    ),
    jsonb_build_object('task_version_before', v_task.version)
  );

  RETURN jsonb_build_object(
    'success', true,
    'task_id', p_task_id,
    'version', v_new_version,
    'updated_at', to_jsonb(v_now),
    'dispatch_created', v_dispatch_rows > 0,
    'already_resolved', false
  );
END;
$$;

COMMENT ON FUNCTION public.operator_unblock_task(uuid, uuid, uuid) IS
  'ONIT-71: снимает tasks.metadata.dispatch_blocked и при активном агенте-исполнителе ставит новую серию attempt=1.';

REVOKE ALL ON FUNCTION public.operator_unblock_task(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operator_unblock_task(uuid, uuid, uuid)
  TO service_role;
