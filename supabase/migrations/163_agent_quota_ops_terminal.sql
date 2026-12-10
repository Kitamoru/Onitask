-- 163_agent_quota_ops_terminal.sql
-- ONIT-102: ops-инструменты в рабочем счётчике.
--
-- Что было не так: ops_lease вызывает check_and_decrement_quota с p_kind = 'work'
-- (то есть проходит по рабочему лимиту), но расход не учитывался: событие
-- ops_terminal писалось в agent_events с tool = 'ops_terminal', которого не было
-- в списке учёта. Агент мог завершать задачи бесконечно, не тратя квоту.
--
-- Что здесь: 'ops_terminal' добавлен в рабочий список и в частичный индекс.
-- ops_lease события не пишет и остаётся только проверкой (его расход не
-- считается) — это осознанно: аренда без завершения не должна съедать лимит.
-- ops_nack не учитывается: наказывать агента за отказ от задачи нельзя.
--
-- Сигнатура не меняется, поэтому достаточно CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION public.check_and_decrement_quota(
  p_workspace_id uuid,
  p_agent_name text,
  p_cost integer DEFAULT 1,
  p_kind text DEFAULT 'work'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
      WHERE tool IN ('create_task', 'move_task', 'escalate_task', 'handoff_task', 'ops_terminal')
    ),
    COUNT(*) FILTER (
      WHERE tool IN (
        'update_task', 'create_subtask', 'delete_task',
        'add_relation', 'remove_relation'
      )
    )
  INTO v_work_used, v_board_used
  FROM public.agent_events
  WHERE workspace_id = p_workspace_id
    AND agent_name = p_agent_name
    AND created_at >= v_day_start
    AND tool IN (
      'create_task', 'move_task', 'escalate_task', 'handoff_task', 'ops_terminal',
      'update_task', 'create_subtask', 'delete_task',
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
    'create_task', 'move_task', 'escalate_task', 'handoff_task', 'ops_terminal',
    'update_task', 'create_subtask', 'delete_task',
    'add_relation', 'remove_relation'
  );

GRANT EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text)
  TO service_role;
