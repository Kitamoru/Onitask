-- ============================================================================
-- 199_agent_connectors_supports_tools.sql
-- onitask · ONIT-69: проба поддержки function calling hosted-коннектором.
--
-- supports_tools: NULL = ещё не проверяли; true = провайдер вернул tool_calls;
-- false = провайдер отклонил tools (400/422). Коннектор с false остаётся на
-- legacy JSON-пути и не тратит запрос на заведомо неподдерживаемый tools.
-- ============================================================================

ALTER TABLE public.agent_connectors
  ADD COLUMN IF NOT EXISTS supports_tools boolean;

COMMENT ON COLUMN public.agent_connectors.supports_tools IS
  'ONIT-69: NULL = не проверяли; true = function calling поддержан (был tool_calls); false = провайдер отклонил tools (400/422).';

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
           c.base_url, c.limits, c.mcp_allowlist, c.skills, c.supports_tools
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
        WHERE tk.id = o.task_id AND tk.active_claim_id IS NOT NULL
      )
    ORDER BY o.created_at
    LIMIT GREATEST(p_limit, 1)
  ) t;
$$;

REVOKE ALL ON FUNCTION public.agent_runtime_pending(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_runtime_pending(int) TO service_role;
