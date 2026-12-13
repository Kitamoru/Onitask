-- ============================================================================
-- Migration 170: время вызова агентского инструмента.
--
-- Зачем: журнал agent_tool_usage (156) считал вызовы, но не давал времени.
-- Без разбивки «ход модели / аутентификация / база / сериализация» любая
-- оптимизация MCP идёт вслепую. duration_ms — полное время обработки вызова
-- на сервере (от разбора запроса до ответа).
-- ============================================================================

ALTER TABLE public.agent_tool_usage
  ADD COLUMN IF NOT EXISTS duration_ms integer;

COMMENT ON COLUMN public.agent_tool_usage.duration_ms IS
  'Время обработки вызова на сервере, мс (null — вызов не измеряли).';

CREATE INDEX IF NOT EXISTS idx_agent_tool_usage_tool_duration
  ON public.agent_tool_usage (tool, duration_ms DESC)
  WHERE duration_ms IS NOT NULL;
