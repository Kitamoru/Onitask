-- 154_agent_events_new_tools_and_quota.sql
--
-- Проблема (найдена 2026-12-09 при аудите пула MCP-инструментов):
--   CHECK agent_events_tool_check не знал 'update_task' / 'create_subtask' /
--   'delete_task', а logAgentEvent (lib/shared/mcpAuth.ts) глотал ошибку вставки.
--   Следствия:
--     1) аудит этих трёх инструментов молча терялся — события не появлялись
--        в agent_events ни разу;
--     2) rate limit create_subtask (checkTaskCreationRateLimit считает строки
--        agent_events с tool='create_subtask') всегда видел 0 — лимит не срабатывал;
--     3) квота мутаций check_and_decrement_quota считала только четыре старых
--        инструмента — новые мутации были безлимитными.
--
-- ВАЖНО: при добавлении нового пишущего инструмента его имя вносится И в этот
-- CHECK, И в список квоты ниже. Иначе аудит снова пропадёт молча.

ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    -- доменные мутации агента
    'create_task', 'update_task', 'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'send_message_to_chat', 'bot_command',
    -- read-only инструменты (в журнал не пишут; перечислены для полноты контракта)
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    -- ops (Arch 0.9)
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    -- agent-runtime
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]));

-- DEFAULT у p_cost обязателен: CREATE OR REPLACE не умеет убирать существующие
-- значения по умолчанию (иначе 42P13 «cannot remove parameter defaults»).
CREATE OR REPLACE FUNCTION public.check_and_decrement_quota(
  p_workspace_id uuid,
  p_agent_name text,
  p_cost integer DEFAULT 1
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_quota_remaining int;
  v_reset_at timestamptz;
  v_current_usage int;
  v_max_quota int;
BEGIN
  SELECT
    ai_mutations_per_day,
    COALESCE(agent_quotas->>p_agent_name, '100')::int
  INTO v_max_quota, v_quota_remaining
  FROM public.workspace_settings
  WHERE workspace_id = p_workspace_id
  LIMIT 1;

  v_max_quota := COALESCE(v_max_quota, 100);

  -- Квота мутаций: считаются ВСЕ пишущие инструменты агента. Список должен
  -- совпадать с доменными мутациями из agent_events_tool_check выше.
  SELECT COUNT(*)
  INTO v_current_usage
  FROM public.agent_events
  WHERE workspace_id = p_workspace_id
    AND agent_name = p_agent_name
    AND tool IN (
      'create_task', 'move_task', 'escalate_task', 'handoff_task',
      'update_task', 'create_subtask', 'delete_task'
    )
    AND created_at >= date_trunc('day', now()) AT TIME ZONE 'UTC';

  v_quota_remaining := v_max_quota - v_current_usage;

  IF v_quota_remaining < p_cost THEN
    RETURN jsonb_build_object(
      'success', false,
      'remaining', 0,
      'max', v_max_quota,
      'used', v_current_usage,
      'message', 'AI mutation quota exhausted for today.'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'remaining', v_quota_remaining - p_cost,
    'max', v_max_quota,
    'used', v_current_usage + p_cost
  );
END;
$function$;
