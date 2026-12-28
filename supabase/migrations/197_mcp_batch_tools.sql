-- ============================================================================
-- 197_mcp_batch_tools.sql
-- onitask · MCP: пакетные инструменты create_tasks / update_tasks (ONIT-93).
--
-- 1. Расширяет agent_events_tool_check именами пакетных событий.
-- 2. Добавляет create_tasks в рабочий счётчик квоты и update_tasks — в
--    досковый. Пакет пишет ОДНО событие на вызов, поэтому одна единица квоты
--    списывается на пакет, а не на каждый элемент.
-- ============================================================================

ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    -- доменные мутации агента
    'create_task', 'create_tasks', 'update_task', 'update_tasks',
    'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'add_relation', 'remove_relation', 'add_comment',
    'complete_subtask',
    'send_message_to_chat', 'bot_command',
    -- ONIT-112 / ONIT-113: вложения задачи и запись в KB
    'attach_task_file', 'update_doc_section',
    -- read-only инструменты (в журнал не пишут; перечислены для полноты)
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    -- ops (Arch 0.9)
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    -- agent-runtime
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]::text[]));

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
        'add_relation', 'remove_relation'
      )
    )
  INTO v_work_used, v_board_used
  FROM public.agent_events
  WHERE workspace_id = p_workspace_id
    AND agent_name = p_agent_name
    AND created_at >= v_day_start
    AND tool IN (
      'create_task', 'create_tasks', 'move_task', 'escalate_task', 'handoff_task',
      'ops_terminal', 'complete_subtask',
      'update_task', 'update_tasks', 'create_subtask', 'delete_task',
      'add_relation', 'remove_relation'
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
    'add_relation', 'remove_relation'
  );

GRANT EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text)
  TO service_role;
