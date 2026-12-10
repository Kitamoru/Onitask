-- 157_agent_relations_comments_status.sql
--
-- MCP-фиксы управления связями, комментариями и квотой (2026-12-10).
--
-- 1. task_relations.created_by: агентские связи, созданные напрямую (create_task
--    писал INSERT в обход RPC), остались без авторства. delete_task и новый
--    remove_relation считают NULL чужим (fail-closed), поэтому без бэкфилла
--    агент не смог бы ни снять, ни удалить собственную связь.
--    Бэкфилл только там, где авторство восстановимо однозначно: обе задачи
--    созданы ОДНИМ воркером типа 'agent'.
--
-- 2. task_attachments.uploaded_by: вложения агента (ops_terminal и
--    agent-runtime) писались без автора. Восстановить можно только те, у
--    которых есть execution_id → task_executions.agent_name → workers.
--    Остальные (execution_id IS NULL) остаются NULL: они лежат на задачах,
--    созданных людьми, а такие задачи агент удалять не вправе, поэтому
--    fail-closed на них ничего не ломает.
--
-- 3. agent_events_tool_check + список квоты: новые инструменты add_relation /
--    remove_relation / add_comment / get_agent_status. ВАЖНО: имя пишущего
--    инструмента вносится И в CHECK, И в список квоты — иначе аудит пропадёт
--    молча (logAgentEvent не роняет вызов), а мутация станет безлимитной.
--    add_comment в квоту НЕ входит: комментарий не меняет состояние задачи.

BEGIN;

-- 1. Авторство связей -------------------------------------------------------
UPDATE public.task_relations tr
   SET created_by = t_from.created_by
  FROM public.tasks t_from,
       public.tasks t_to
 WHERE tr.created_by IS NULL
   AND t_from.id = tr.from_task_id
   AND t_to.id = tr.to_task_id
   AND t_from.created_by IS NOT NULL
   AND t_from.created_by = t_to.created_by
   AND EXISTS (
     SELECT 1
       FROM public.workers w
      WHERE w.id = t_from.created_by
        AND w.type = 'agent'
   );

-- 2. Авторство вложений агента ----------------------------------------------
UPDATE public.task_attachments a
   SET uploaded_by = w.id
  FROM public.task_executions e
  JOIN public.workers w
    ON w.workspace_id = e.workspace_id
   AND w.source_id = 'agent::' || e.agent_name
 WHERE a.uploaded_by IS NULL
   AND a.execution_id IS NOT NULL
   AND e.id = a.execution_id;

-- 3. Аудит: новые инструменты ----------------------------------------------
ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    -- доменные мутации агента
    'create_task', 'update_task', 'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'add_relation', 'remove_relation', 'add_comment',
    'send_message_to_chat', 'bot_command',
    -- read-only инструменты (в журнал не пишут; перечислены для полноты контракта)
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    -- ops (Arch 0.9)
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    -- agent-runtime
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]));

-- 4. Квота: add_relation / remove_relation ---------------------------------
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
  -- add_comment намеренно НЕ в списке (комментарий не меняет состояние задачи).
  SELECT COUNT(*)
  INTO v_current_usage
  FROM public.agent_events
  WHERE workspace_id = p_workspace_id
    AND agent_name = p_agent_name
    AND tool IN (
      'create_task', 'move_task', 'escalate_task', 'handoff_task',
      'update_task', 'create_subtask', 'delete_task',
      'add_relation', 'remove_relation'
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

COMMIT;
