-- ============================================================================
-- 202_operator_checkpoint_rpc.sql
-- onitask · ONIT-71: решения оператора по контрольной точке и снятие метки
-- dispatch_blocked.
--
-- operator_checkpoint_decision(action):
--   continue — снять эскалацию, вернуть агенту новой серией attempt=1;
--   return   — то же + обязательный комментарий-поправка;
--   accept   — перевести в review, результат контрольной точки — комментарием;
--   stop     — вернуть в backlog, поставить dispatch_blocked=true, отменить
--              pending outbox (артефакты/вложения сохраняются).
-- operator_unblock_task — снять dispatch_blocked и, если задача назначена
-- активному агенту, поставить pending outbox attempt=1 (как ручной retry).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.operator_checkpoint_decision(
  p_workspace_id uuid,
  p_task_id uuid,
  p_actor_worker_id uuid,
  p_action text,
  p_comment text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_task public.tasks%ROWTYPE;
  v_actor public.workers%ROWTYPE;
  v_agent_worker_id uuid;
  v_agent_display text;
  v_agent_name text;
  v_action text := lower(btrim(COALESCE(p_action, '')));
  v_comment text := NULLIF(btrim(COALESCE(p_comment, '')), '');
  v_now timestamptz := now();
  v_new_version integer;
  v_task_status text;
  v_dispatch_rows integer := 0;
  v_dispatch_cancelled integer := 0;
  v_checkpoint jsonb;
  v_decision jsonb;
  v_report text;
  v_comment_saved boolean := false;
  v_event_tool text;
BEGIN
  IF p_workspace_id IS NULL OR p_task_id IS NULL OR p_actor_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'workspace, task and actor worker are required.');
  END IF;
  IF v_action NOT IN ('continue', 'accept', 'return', 'stop') THEN
    RETURN public.ops_error('invalid_request', 'action must be continue|accept|return|stop.');
  END IF;
  IF v_action = 'return' AND v_comment IS NULL THEN
    RETURN public.ops_error('invalid_request', 'return requires a comment.');
  END IF;
  IF v_comment IS NOT NULL AND char_length(v_comment) > 2000 THEN
    RETURN public.ops_error('invalid_request', 'comment must be at most 2000 characters.');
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

  -- Идемпотентный повтор после уже принятого решения.
  IF v_task.needs_human = false THEN
    RETURN jsonb_build_object(
      'success', true,
      'task_id', v_task.id,
      'action', v_action,
      'task_status', v_task."column",
      'needs_human', false,
      'escalation_reason', NULL,
      'version', v_task.version,
      'updated_at', v_task.updated_at,
      'dispatch_created', false,
      'dispatch_cancelled', 0,
      'comment_saved', false,
      'already_resolved', true
    );
  END IF;
  IF v_task."column" = 'done' THEN
    RETURN public.ops_error('task_done', 'completed task cannot be changed.');
  END IF;
  IF v_task.active_claim_id IS NOT NULL THEN
    RETURN public.ops_error('task_already_claimed', 'task already has an open execution.');
  END IF;

  v_checkpoint := CASE
    WHEN jsonb_typeof(v_task.metadata->'checkpoint') = 'object' THEN v_task.metadata->'checkpoint'
    ELSE NULL
  END;
  IF v_checkpoint IS NULL THEN
    RETURN public.ops_error('checkpoint_not_found', 'task has no checkpoint metadata.');
  END IF;

  SELECT w.id, w.display_name, substring(w.source_id FROM 8)
    INTO v_agent_worker_id, v_agent_display, v_agent_name
    FROM public.workers w
   WHERE w.id = v_task.assigned_to
     AND w.workspace_id = p_workspace_id
     AND w.type = 'agent'
     AND w.is_active = true
     AND w.source_id LIKE 'agent::%'
   LIMIT 1;

  IF v_action IN ('continue', 'return') AND v_agent_name IS NULL THEN
    RETURN public.ops_error('agent_not_assigned', 'task is not assigned to an active agent.');
  END IF;
  IF v_action IN ('accept', 'stop') THEN
    v_agent_name := v_agent_name;
  END IF;

  v_decision := jsonb_build_object(
    'action', v_action,
    'comment', v_comment,
    'actor_worker_id', v_actor.id,
    'actor_name', v_actor.display_name,
    'at', v_now
  );
  v_report := NULLIF(left(btrim(COALESCE(v_checkpoint->>'report', v_checkpoint->>'summary', '')), 2000), '');
  v_event_tool := 'human_checkpoint_' || v_action;

  IF v_action IN ('continue', 'return') THEN
    UPDATE public.tasks
       SET needs_human = false,
           escalation_reason = NULL,
           metadata = (COALESCE(metadata, '{}'::jsonb)
             - 'suggested_action'
             - 'nack_reason'
             - 'nack_detail'
             - 'max_attempts_exceeded')
             || jsonb_build_object('checkpoint_decision', v_decision)
             || CASE
                  WHEN v_comment IS NULL THEN '{}'::jsonb
                  ELSE jsonb_build_object(
                    'operator_answer', v_comment,
                    'operator_answer_at', to_jsonb(v_now)
                  )
                END,
           updated_at = v_now
     WHERE id = p_task_id
     RETURNING version, "column" INTO v_new_version, v_task_status;

    IF v_comment IS NOT NULL THEN
      INSERT INTO public.task_comments (
        workspace_id, task_id, author_id, author_name, author_type, body, source
      ) VALUES (
        p_workspace_id, p_task_id, v_actor.id, v_actor.display_name,
        'human', v_comment, 'twa'
      );
      v_comment_saved := true;
    END IF;

    INSERT INTO public.task_comments (
      workspace_id, task_id, author_id, author_name, author_type, body, source
    ) VALUES (
      p_workspace_id, p_task_id, v_actor.id, v_actor.display_name, 'human',
      CASE WHEN v_action = 'return'
        THEN 'Возвращено с комментарием — агент продолжает с поправкой.'
        ELSE 'Контрольная точка подтверждена — агент продолжает.' END,
      'system'
    );

    -- Продолжение после контрольной точки — новая серия попыток (attempt=1):
    -- у агента снова есть три попытки при транзиентных сбоях.
    INSERT INTO public.dispatch_outbox (
      workspace_id, task_id, agent_name, attempt, payload
    ) VALUES (
      p_workspace_id, p_task_id, v_agent_name, 1,
      jsonb_build_object(
        'source', 'checkpoint_' || v_action,
        'actor_worker_id', v_actor.id,
        'checkpoint_continue', true
      )
      || CASE
           WHEN v_comment IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object('operator_answer', v_comment)
         END
    )
    ON CONFLICT (task_id) WHERE status = 'pending' DO NOTHING;
    GET DIAGNOSTICS v_dispatch_rows = ROW_COUNT;

  ELSIF v_action = 'accept' THEN
    UPDATE public.tasks
       SET "column" = 'review',
           moved_to_column_at = v_now,
           needs_human = false,
           escalation_reason = NULL,
           metadata = (COALESCE(metadata, '{}'::jsonb)
             - 'suggested_action'
             - 'nack_reason'
             - 'nack_detail'
             - 'max_attempts_exceeded')
             || jsonb_build_object('checkpoint_decision', v_decision),
           updated_at = v_now
     WHERE id = p_task_id
     RETURNING version, "column" INTO v_new_version, v_task_status;

    IF v_comment IS NOT NULL THEN
      INSERT INTO public.task_comments (
        workspace_id, task_id, author_id, author_name, author_type, body, source
      ) VALUES (
        p_workspace_id, p_task_id, v_actor.id, v_actor.display_name,
        'human', v_comment, 'twa'
      );
      v_comment_saved := true;
    END IF;

    IF v_report IS NOT NULL THEN
      INSERT INTO public.task_comments (
        workspace_id, task_id, author_id, author_name, author_type,
        body, source, consolidated
      ) VALUES (
        p_workspace_id,
        p_task_id,
        COALESCE(v_agent_worker_id, v_actor.id),
        CASE WHEN v_agent_worker_id IS NOT NULL
             THEN COALESCE(v_agent_display, 'Агент')
             ELSE v_actor.display_name END,
        CASE WHEN v_agent_worker_id IS NOT NULL THEN 'agent' ELSE 'human' END,
        v_report,
        'result',
        false
      );
    END IF;

    INSERT INTO public.task_comments (
      workspace_id, task_id, author_id, author_name, author_type, body, source
    ) VALUES (
      p_workspace_id, p_task_id, v_actor.id, v_actor.display_name, 'human',
      'Промежуточный результат принят как готовый — задача на проверке.',
      'system'
    );

    UPDATE public.dispatch_outbox
       SET status = 'failed',
           error = 'checkpoint accepted'
     WHERE task_id = p_task_id
       AND status = 'pending';
    GET DIAGNOSTICS v_dispatch_cancelled = ROW_COUNT;

  ELSE -- stop
    UPDATE public.tasks
       SET "column" = 'backlog',
           moved_to_column_at = v_now,
           needs_human = false,
           escalation_reason = NULL,
           metadata = (COALESCE(metadata, '{}'::jsonb)
             - 'suggested_action'
             - 'nack_reason'
             - 'nack_detail'
             - 'max_attempts_exceeded')
             || jsonb_build_object('checkpoint_decision', v_decision)
             || jsonb_build_object('dispatch_blocked', true),
           updated_at = v_now
     WHERE id = p_task_id
     RETURNING version, "column" INTO v_new_version, v_task_status;

    IF v_comment IS NOT NULL THEN
      INSERT INTO public.task_comments (
        workspace_id, task_id, author_id, author_name, author_type, body, source
      ) VALUES (
        p_workspace_id, p_task_id, v_actor.id, v_actor.display_name,
        'human', v_comment, 'twa'
      );
      v_comment_saved := true;
    END IF;

    INSERT INTO public.task_comments (
      workspace_id, task_id, author_id, author_name, author_type, body, source
    ) VALUES (
      p_workspace_id, p_task_id, v_actor.id, v_actor.display_name, 'human',
      'Выполнение остановлено человеком; артефакты промежуточного результата сохранены.',
      'system'
    );

    UPDATE public.dispatch_outbox
       SET status = 'failed',
           error = 'checkpoint stopped'
     WHERE task_id = p_task_id
       AND status = 'pending';
    GET DIAGNOSTICS v_dispatch_cancelled = ROW_COUNT;
  END IF;

  INSERT INTO public.agent_events (
    workspace_id, agent_name, tool, task_id, summary, metadata, state_before
  ) VALUES (
    p_workspace_id,
    COALESCE(v_agent_name, 'human'),
    v_event_tool,
    p_task_id,
    v_action,
    jsonb_build_object(
      'action', v_action,
      'actor_worker_id', v_actor.id,
      'actor_name', v_actor.display_name,
      'comment', v_comment,
      'dispatch_created', v_dispatch_rows > 0,
      'dispatch_cancelled', v_dispatch_cancelled,
      'task_status', v_task_status
    ),
    jsonb_build_object('task_version_before', v_task.version, 'needs_human', v_task.needs_human)
  );

  RETURN jsonb_build_object(
    'success', true,
    'task_id', p_task_id,
    'action', v_action,
    'task_status', v_task_status,
    'needs_human', false,
    'escalation_reason', NULL,
    'version', v_new_version,
    'updated_at', to_jsonb(v_now),
    'dispatch_created', v_dispatch_rows > 0,
    'dispatch_cancelled', v_dispatch_cancelled,
    'comment_saved', v_comment_saved,
    'already_resolved', false
  );
END;
$$;

COMMENT ON FUNCTION public.operator_checkpoint_decision(uuid, uuid, uuid, text, text) IS
  'ONIT-71: решение оператора по контрольной точке: continue|accept|return|stop; продолжение ставит новую серию attempt=1, stop ставит dispatch_blocked.';

REVOKE ALL ON FUNCTION public.operator_checkpoint_decision(uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operator_checkpoint_decision(uuid, uuid, uuid, text, text)
  TO service_role;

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
