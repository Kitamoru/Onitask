-- Migration 156: лёгкий журнал вызовов агентских инструментов.
--
-- Зачем: по agent_events нельзя понять, чем реально пользуются агенты — туда
-- пишутся только мутации (logAgentEvent), а read-only инструменты
-- (get_tasks_by_column, get_task_context, get_subtasks, …) не оставляют следа.
-- Эта таблица пишет одну строку на КАЖДЫЙ вызов инструмента из двух точек
-- входа (MCP-роут и handleAgentRequest), не трогая доменный слой и
-- logAgentEvent.
--
-- Только append: строки не обновляются и не удаляются приложением. Рост — по
-- одной строке на вызов; старые строки чистятся по created_at.

CREATE TABLE IF NOT EXISTS public.agent_tool_usage (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  agent_name   text        NOT NULL,
  tool         text        NOT NULL,
  transport    text        NOT NULL CHECK (transport IN ('mcp', 'rest')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_tool_usage_workspace_created
  ON public.agent_tool_usage (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_tool_usage_agent_tool_created
  ON public.agent_tool_usage (agent_name, tool, created_at DESC);

ALTER TABLE public.agent_tool_usage ENABLE ROW LEVEL SECURITY;

-- Пишет и читает только API-слой (service role); клиенту таблица не нужна.
CREATE POLICY "service_role_full_access_on_agent_tool_usage"
  ON public.agent_tool_usage
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMENT ON TABLE public.agent_tool_usage IS
  'Журнал вызовов агентских инструментов: одна строка на каждый вызов, включая read-only. transport = mcp | rest.';
