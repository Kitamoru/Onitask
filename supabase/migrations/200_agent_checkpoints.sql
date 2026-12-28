-- ============================================================================
-- 200_agent_checkpoints.sql
-- onitask · ONIT-71: политика контрольных точек, выдача задач и защита от
-- повторной выдачи после «Остановить».
--
-- 1. agent_connectors.checkpoint_policy — массив политик plan|budget|always|never
--    (по умолчанию plan+budget).
-- 2. agent_runtime_pending возвращает checkpoint_policy и не отдаёт задачи с
--    metadata.dispatch_blocked = true.
-- 3. Защитный триггер dispatch_outbox: pending-строка для заблокированной
--    задачи сразу становится failed (страховка, пока ops_lease не проверяет
--    метку — полная проверка в ONIT-86).
-- 4. agent_events_tool_check дополнен событиями действий человека:
--    human_checkpoint_continue/accept/return/stop, human_unblock.
-- ============================================================================

ALTER TABLE public.agent_connectors
  ADD COLUMN IF NOT EXISTS checkpoint_policy text[] NOT NULL
  DEFAULT ARRAY['plan','budget']::text[];

ALTER TABLE public.agent_connectors
  DROP CONSTRAINT IF EXISTS agent_connectors_checkpoint_policy_check;

ALTER TABLE public.agent_connectors
  ADD CONSTRAINT agent_connectors_checkpoint_policy_check
  CHECK (checkpoint_policy <@ ARRAY['plan','budget','always','never']::text[]);

COMMENT ON COLUMN public.agent_connectors.checkpoint_policy IS
  'ONIT-71: политики контрольных точек (plan, budget, always, never); по умолчанию plan+budget.';

-- 2. agent_runtime_pending: + checkpoint_policy, пропуск dispatch_blocked.
CREATE OR REPLACE FUNCTION public.agent_runtime_pending(p_limit int DEFAULT 5)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  FROM (
    SELECT o.id AS outbox_id, o.workspace_id, o.agent_name, o.task_id,
           o.attempt, c.id AS connector_id, c.autonomy, c.kind, c.model,
           c.base_url, c.limits, c.mcp_allowlist, c.skills, c.supports_tools,
           c.checkpoint_policy
    FROM public.dispatch_outbox o
    JOIN public.agent_connectors c
      ON c.workspace_id = o.workspace_id
     AND c.agent_name   = o.agent_name
    WHERE o.status = 'pending'
      AND c.revoked_at IS NULL
      AND c.is_active
      AND NOT c.is_paused
      AND c.autonomy <> 'observer'
      AND NOT EXISTS (
        SELECT 1 FROM public.tasks tk
        WHERE tk.id = o.task_id
          AND (
            tk.active_claim_id IS NOT NULL
            OR COALESCE(tk.metadata->>'dispatch_blocked', 'false') = 'true'
          )
      )
    ORDER BY o.created_at
    LIMIT GREATEST(p_limit, 1)
  ) t;
$$;

REVOKE ALL ON FUNCTION public.agent_runtime_pending(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_runtime_pending(int) TO service_role;

-- 3. Защитный триггер outbox для dispatch_blocked.
CREATE OR REPLACE FUNCTION public.dispatch_outbox_guard_blocked()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_blocked boolean := false;
BEGIN
  SELECT COALESCE((t.metadata->>'dispatch_blocked') = 'true', false)
    INTO v_blocked
    FROM public.tasks t
   WHERE t.id = NEW.task_id;
  IF COALESCE(v_blocked, false) THEN
    NEW.status := 'failed';
    NEW.error := COALESCE(NEW.error, 'dispatch_blocked');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_dispatch_outbox_guard_blocked ON public.dispatch_outbox;
CREATE TRIGGER trg_dispatch_outbox_guard_blocked
BEFORE INSERT ON public.dispatch_outbox
FOR EACH ROW EXECUTE FUNCTION public.dispatch_outbox_guard_blocked();

-- 4. События человека в ленте задачи.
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
    'human_checkpoint_continue', 'human_checkpoint_accept',
    'human_checkpoint_return', 'human_checkpoint_stop', 'human_unblock',
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]::text[]));
