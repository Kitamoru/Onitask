-- ============================================================================
-- 215_ops_terminal_suggested_action.sql
-- onitask · «Вопрос агента»: сохранять suggested_action при outcome=escalate.
--
-- 201 (ops_terminal) при не-checkpoint эскалации кладёт в tasks.metadata
-- только ops_terminal_summary/recommendation/claimed_files/v_files, а
-- trg_escalation_alert читает suggested_action именно из tasks.metadata.
-- Hosted-runtime передаёт текст вопроса в p_metadata->>'suggested_action' —
-- без этой миграции карточка вопроса придёт без текста.
--
-- Функция — полная копия определения из 201 с одним дополнением в
-- escalate-ветке (не checkpoint). SECURITY DEFINER/search_path из 201;
-- гранты — как у остальных ops_* RPC: только service_role.
-- ============================================================================

-- ============================================================================
-- 201_ops_terminal_checkpoint.sql
-- onitask · ONIT-71: ops_terminal сохраняет контрольную точку в tasks.metadata.
--
-- При outcome=escalate и p_metadata->>'checkpoint' = 'true' в tasks.metadata
-- пишется нормализованный блок checkpoint {summary, report, remaining_steps,
-- next_action, attachments, created_at, run_id, reason}, а escalation_reason
-- становится 'checkpoint' — по этому токену очередь внимания и бот узнают
-- карточку контрольной точки. Полный p_metadata по-прежнему остаётся в
-- task_executions.metadata. Новых таблиц/хранилищ нет.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.ops_terminal(
  p_execution_id uuid,
  p_runtime_id   uuid,
  p_task_id      uuid,
  p_task_version int,
  p_outcome      text,
  p_summary      text DEFAULT NULL,
  p_metadata     jsonb DEFAULT '{}'::jsonb,
  p_next_owner   text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_exec            record;
  v_agent_worker    uuid;
  v_agent_name      text;
  v_new_version     int;
  v_target_column   text;
  v_details         text;
  v_recommendation  text;
  v_claimed_files   jsonb;
  v_files           jsonb;
  v_checkpoint      jsonb;
BEGIN
  IF p_outcome NOT IN ('review', 'escalate', 'handoff') THEN
    RETURN public.ops_error('invalid_request', 'outcome must be review|escalate|handoff.');
  END IF;

  v_files := '{}'::jsonb;
  IF jsonb_typeof(p_metadata->'attachments') = 'array' THEN
    v_files := v_files || jsonb_build_object(
      'attachments_count', jsonb_array_length(p_metadata->'attachments')
    );
  END IF;
  IF jsonb_typeof(p_metadata->'attachments_failed') = 'array'
     AND jsonb_array_length(p_metadata->'attachments_failed') > 0 THEN
    v_files := v_files || jsonb_build_object(
      'attachments_failed', p_metadata->'attachments_failed'
    );
  END IF;
  IF jsonb_typeof(p_metadata->'attachments_rejected') = 'array'
     AND jsonb_array_length(p_metadata->'attachments_rejected') > 0 THEN
    v_files := v_files || jsonb_build_object(
      'attachments_rejected', p_metadata->'attachments_rejected'
    );
  END IF;

  SELECT e.*, t."column" AS task_column, t.version AS current_version,
         t.active_claim_id AS task_claim, t.assigned_to AS task_assigned
    INTO v_exec
    FROM public.task_executions e
    JOIN public.tasks t ON t.id = e.task_id
   WHERE e.id = p_execution_id
   FOR UPDATE OF e, t;

  IF NOT FOUND THEN
    RETURN public.ops_error('execution_not_found', 'execution not found.');
  END IF;
  IF v_exec.runtime_id IS DISTINCT FROM p_runtime_id THEN
    RETURN public.ops_error('stale_claim', 'runtime_id does not own this execution.');
  END IF;
  IF v_exec.task_id IS DISTINCT FROM p_task_id THEN
    RETURN public.ops_error('stale_claim', 'execution/task mismatch.');
  END IF;

  IF v_exec.status = 'closed' THEN
    IF v_exec.terminal_outcome = p_outcome THEN
      RETURN jsonb_build_object(
        'execution_id', p_execution_id,
        'task_id', p_task_id,
        'task_version', v_exec.current_version,
        'outcome', p_outcome,
        'task_status', v_exec.task_column,
        'execution_status', 'closed'
      );
    END IF;
    RETURN public.ops_error('claim_closed', 'execution already closed with a different terminal outcome.');
  END IF;
  IF v_exec.status = 'expired' THEN
    RETURN public.ops_error('stale_claim', 'execution expired (reaped); lease again.');
  END IF;
  IF v_exec.task_claim IS DISTINCT FROM p_execution_id THEN
    RETURN public.ops_error('stale_claim', 'task claim pointer does not match execution.');
  END IF;
  IF v_exec.current_version IS DISTINCT FROM p_task_version THEN
    RETURN public.ops_error('version_conflict', 'task version changed since lease (CAS).');
  END IF;

  PERFORM set_config('onitask.ops_mutation', '1', true);
  v_details := NULLIF(left(btrim(COALESCE(p_metadata->>'details', '')), 2000), '');
  v_recommendation := NULLIF(left(btrim(COALESCE(p_metadata->>'recommendation', '')), 1000), '');
  v_claimed_files := CASE
    WHEN jsonb_typeof(p_metadata->'claimed_files') = 'array' THEN p_metadata->'claimed_files'
    ELSE '[]'::jsonb
  END;

  -- ONIT-71: нормализованная контрольная точка (только для escalate).
  IF p_outcome = 'escalate' AND p_metadata->>'checkpoint' = 'true' THEN
    v_checkpoint := jsonb_build_object(
      'summary', left(btrim(COALESCE(p_summary, '')), 2000),
      'report', left(
        COALESCE(v_details, NULLIF(btrim(COALESCE(p_summary, '')), '')),
        2000
      ),
      'remaining_steps', COALESCE((
        SELECT jsonb_agg(left(btrim(s.step), 500))
        FROM (
          SELECT value AS step
          FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(p_metadata->'remaining_steps') = 'array'
                 THEN p_metadata->'remaining_steps' ELSE '[]'::jsonb END
          ) AS value
          LIMIT 20
        ) s
        WHERE btrim(s.step) <> ''
      ), '[]'::jsonb),
      'next_action', left(btrim(COALESCE(p_metadata->>'next_action', '')), 500),
      'attachments', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'filename', item->>'filename',
          'mime_type', item->>'mime_type',
          'size_bytes', CASE WHEN jsonb_typeof(item->'size_bytes') = 'number'
                             THEN item->'size_bytes' ELSE NULL END
        ))
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(p_metadata->'attachments') = 'array'
               THEN p_metadata->'attachments' ELSE '[]'::jsonb END
        ) AS item
        WHERE COALESCE(item->>'filename', '') <> ''
      ), '[]'::jsonb),
      'created_at', to_jsonb(now()),
      'run_id', p_metadata->>'run_id',
      'reason', p_metadata->>'escalation_reason'
    );
  END IF;

  IF p_outcome = 'review' THEN
    UPDATE public.tasks
    SET "column" = 'review',
        metadata = COALESCE(metadata, '{}'::jsonb) ||
          jsonb_build_object(
            'ops_terminal_summary', p_summary,
            'has_result_details', v_details IS NOT NULL,
            'recommendation', v_recommendation,
            'claimed_files', v_claimed_files
          ) || v_files
    WHERE id = p_task_id;
    v_target_column := 'review';

    IF v_details IS NOT NULL THEN
      SELECT w.id, w.display_name
        INTO v_agent_worker, v_agent_name
        FROM public.workers w
       WHERE w.workspace_id = v_exec.workspace_id
         AND w.type = 'agent'
         AND w.source_id = v_exec.agent_name
       LIMIT 1;

      INSERT INTO public.task_comments
        (workspace_id, task_id, author_id, author_name, author_type,
         body, source, consolidated)
      VALUES
        (v_exec.workspace_id,
         p_task_id,
         v_agent_worker,
         COALESCE(v_agent_name, 'Агент'),
         'agent',
         v_details,
         'result',
         false);
    END IF;

  ELSIF p_outcome = 'escalate' THEN
    IF v_checkpoint IS NOT NULL THEN
      UPDATE public.tasks
      SET "column" = v_exec.task_column,
          needs_human = true,
          escalation_reason = 'checkpoint',
          metadata = (COALESCE(metadata, '{}'::jsonb)
            - 'checkpoint_decision' - 'operator_answer' - 'operator_answer_at')
            || jsonb_build_object(
              'ops_terminal_summary', p_summary,
              'recommendation', v_recommendation,
              'claimed_files', v_claimed_files
            ) || v_files
            || jsonb_build_object('checkpoint', v_checkpoint)
      WHERE id = p_task_id;
    ELSE
      UPDATE public.tasks
      SET "column" = v_exec.task_column,
          needs_human = true,
          escalation_reason = COALESCE(p_metadata->>'escalation_reason', p_summary, 'escalate'),
          metadata = COALESCE(metadata, '{}'::jsonb) ||
            jsonb_build_object(
              'ops_terminal_summary', p_summary,
              'recommendation', v_recommendation,
              'claimed_files', v_claimed_files
            ) || v_files ||
            CASE
              WHEN p_metadata ? 'suggested_action'
                THEN jsonb_build_object('suggested_action', p_metadata->>'suggested_action')
              ELSE '{}'::jsonb
            END
      WHERE id = p_task_id;
    END IF;
    v_target_column := v_exec.task_column;

  ELSIF p_outcome = 'handoff' THEN
    IF p_next_owner IS NULL OR p_next_owner = '' THEN
      RETURN public.ops_error('invalid_request', 'handoff requires next_owner.');
    END IF;

    IF p_next_owner LIKE 'agent:%' THEN
      v_agent_worker := public.ops_ensure_worker(
        v_exec.workspace_id, substring(p_next_owner from 7)
      );
      IF v_agent_worker IS NULL THEN
        RETURN public.ops_error('agent_not_allowed', 'handoff target agent worker could not be resolved.');
      END IF;
      UPDATE public.tasks
      SET assigned_to = v_agent_worker,
          handoff_to = NULL,
          metadata = COALESCE(metadata, '{}'::jsonb) ||
            jsonb_build_object(
              'handoff_notes', p_metadata->>'handoff_notes',
              'ops_terminal_summary', p_summary,
              'recommendation', v_recommendation,
              'claimed_files', v_claimed_files
            ) || v_files
      WHERE id = p_task_id;
      INSERT INTO public.dispatch_outbox (workspace_id, task_id, agent_name, attempt, payload)
      VALUES (
        v_exec.workspace_id,
        p_task_id,
        substring(p_next_owner from 7), 1,
        jsonb_build_object('handoff_of', v_exec.id, 'handoff_to', p_next_owner)
      )
      ON CONFLICT (task_id) WHERE status = 'pending' DO NOTHING;
      v_target_column := v_exec.task_column;

    ELSIF p_next_owner = 'human' THEN
      UPDATE public.tasks
      SET assigned_to = NULL,
          needs_human = true,
          escalation_reason = coalesce(p_metadata->>'escalation_reason', p_summary, 'handoff'),
          metadata = COALESCE(metadata, '{}'::jsonb) ||
            jsonb_build_object(
              'ops_terminal_summary', p_summary,
              'recommendation', v_recommendation,
              'claimed_files', v_claimed_files
            ) || v_files
      WHERE id = p_task_id;
      v_target_column := v_exec.task_column;
    ELSE
      RETURN public.ops_error('invalid_request', 'handoff next_owner must be agent:<name> or human.');
    END IF;
  END IF;

  UPDATE public.task_executions
  SET status = 'closed',
      terminal_outcome = p_outcome,
      summary = p_summary,
      metadata = COALESCE(metadata, '{}'::jsonb) || p_metadata,
      closed_at = now()
  WHERE id = p_execution_id;

  UPDATE public.tasks
  SET active_claim_id = NULL
  WHERE id = p_task_id AND active_claim_id = p_execution_id;

  SELECT version INTO v_new_version FROM public.tasks WHERE id = p_task_id;

  INSERT INTO public.agent_events
    (workspace_id, agent_name, tool, task_id, summary, metadata, state_before)
  VALUES
    (v_exec.workspace_id, v_exec.agent_name, 'ops_terminal', p_task_id,
     p_outcome,
     jsonb_build_object(
       'outcome', p_outcome,
       'summary', p_summary,
       'has_details', v_details IS NOT NULL,
       'has_recommendation', v_recommendation IS NOT NULL,
       'claimed_files', v_claimed_files,
       'execution_id', p_execution_id,
       'reason', p_summary,
       'checkpoint', v_checkpoint IS NOT NULL
     ),
     jsonb_build_object('task_version_before', v_exec.current_version, 'outcome', p_outcome)
    );

  RETURN jsonb_build_object(
    'execution_id', p_execution_id,
    'task_id', p_task_id,
    'task_version', v_new_version,
    'outcome', p_outcome,
    'task_status', v_target_column,
    'execution_status', 'closed'
  );
END;
$$;

COMMENT ON FUNCTION public.ops_terminal IS
  '104 + 134 + 137 + ONIT-71 + 215: + recommendation, claimed_files, диагностика вложений, checkpoint в tasks.metadata и suggested_action при escalate (текст вопроса агента).';

REVOKE ALL ON FUNCTION public.ops_terminal(uuid, uuid, uuid, int, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_terminal(uuid, uuid, uuid, int, text, text, jsonb, text) TO service_role;
