-- ============================================================================
-- 209_platform_media_tools.sql
-- onitask · hosted-runtime: платформенные медиа-инструменты.
--
-- 1. Расширяет agent_events_tool_check: generate_image, convert_pdf_to_docx.
-- 2. check_and_decrement_quota: новые инструменты расходуют board-квоту
--    (успешные вызовы; metadata.ok='false' не считается), partial index дополнен.
-- 3. Bucket task-attachments: file_size_limit = 10 МБ (было 2 МБ).
-- ============================================================================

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
    'web_search', 'web_fetch',
    'generate_image', 'convert_pdf_to_docx',
    'human_checkpoint_continue', 'human_checkpoint_accept',
    'human_checkpoint_return', 'human_checkpoint_stop', 'human_unblock',
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]::text[]));

COMMENT ON CONSTRAINT agent_events_tool_check ON public.agent_events IS
  'Runtime tools include generate_image and convert_pdf_to_docx since 209.';

CREATE OR REPLACE FUNCTION public.check_and_decrement_quota(
  p_workspace_id uuid,
  p_agent_name text,
  p_cost integer DEFAULT 1,
  p_kind text DEFAULT 'work'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $function$
DECLARE
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_kind text := CASE WHEN p_kind = 'board' THEN 'board' ELSE 'work' END;
  v_work_max int;
  v_board_max int;
  v_work_used int;
  v_board_used int;
  v_max int;
  v_used int;
  v_allowed boolean;
BEGIN
  SELECT
    COALESCE(NULLIF(agent_quotas->>p_agent_name, '')::int, ai_mutations_per_day, 100),
    COALESCE(board_ops_per_day, 500)
  INTO v_work_max, v_board_max
  FROM public.workspace_settings
  WHERE workspace_id = p_workspace_id
  LIMIT 1;

  v_work_max := COALESCE(v_work_max, 100);
  v_board_max := COALESCE(v_board_max, 500);

  SELECT
    COUNT(*) FILTER (
      WHERE tool IN (
        'create_task', 'create_tasks', 'move_task', 'escalate_task', 'handoff_task',
        'ops_terminal', 'complete_subtask'
      )
    ),
    COUNT(*) FILTER (
      WHERE tool IN (
        'update_task', 'update_tasks', 'create_subtask', 'delete_task',
        'add_relation', 'remove_relation',
        'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
        'generate_image', 'convert_pdf_to_docx'
      )
      AND NOT (
        tool IN (
          'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
          'generate_image', 'convert_pdf_to_docx'
        )
        AND COALESCE(metadata->>'ok', 'true') = 'false'
      )
    )
  INTO v_work_used, v_board_used
  FROM public.agent_events
  WHERE workspace_id = p_workspace_id
    AND agent_name = p_agent_name
    AND created_at >= v_day_start
    AND (
      tool IN (
        'create_task', 'create_tasks', 'move_task', 'escalate_task', 'handoff_task',
        'ops_terminal', 'complete_subtask',
        'update_task', 'update_tasks', 'create_subtask', 'delete_task',
        'add_relation', 'remove_relation',
        'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
        'generate_image', 'convert_pdf_to_docx'
      )
    )
    AND NOT (
      tool IN (
        'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
        'generate_image', 'convert_pdf_to_docx'
      )
      AND COALESCE(metadata->>'ok', 'true') = 'false'
    );

  v_max := CASE WHEN v_kind = 'board' THEN v_board_max ELSE v_work_max END;
  v_used := CASE WHEN v_kind = 'board' THEN v_board_used ELSE v_work_used END;
  v_allowed := (v_max - v_used) >= p_cost;

  RETURN jsonb_build_object(
    'success', v_allowed,
    'kind', v_kind,
    'used', v_used,
    'max', v_max,
    'remaining', GREATEST(
      v_max - v_used - CASE WHEN v_allowed THEN p_cost ELSE 0 END, 0
    ),
    'resets_at', v_day_start + interval '1 day',
    'work', jsonb_build_object(
      'used', v_work_used,
      'max', v_work_max,
      'remaining', GREATEST(v_work_max - v_work_used, 0)
    ),
    'board', jsonb_build_object(
      'used', v_board_used,
      'max', v_board_max,
      'remaining', GREATEST(v_board_max - v_board_used, 0)
    )
  );
END;
$function$;

DROP INDEX IF EXISTS public.idx_agent_events_quota;

CREATE INDEX idx_agent_events_quota
  ON public.agent_events (workspace_id, agent_name, created_at)
  WHERE tool IN (
    'create_task', 'create_tasks', 'move_task', 'escalate_task', 'handoff_task',
    'ops_terminal', 'complete_subtask',
    'update_task', 'update_tasks', 'create_subtask', 'delete_task',
    'add_relation', 'remove_relation',
    'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
    'generate_image', 'convert_pdf_to_docx'
  );

GRANT EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text)
  TO service_role;

UPDATE storage.buckets
SET file_size_limit = 10485760
WHERE id = 'task-attachments';
