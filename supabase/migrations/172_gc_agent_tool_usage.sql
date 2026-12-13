-- ============================================================================
-- 172_gc_agent_tool_usage.sql
-- Ежедневная уборка журнала вызовов агентских инструментов (agent_tool_usage).
--
-- Зачем: журнал (миграция 156) — append-only таблица, одна строка на каждый
-- вызов инструмента (MCP и REST). Читают её два места: счётчик общего лимита
-- запросов агента (ему нужны строки последней минуты) и разбор длительности
-- вызовов. Никто её не чистил, а при лимите 240 запросов/мин один активный
-- агент даёт ~345 тыс. строк в сутки — таблица растёт быстрее, чем её
-- успевают просматривать, и каждый count по ней дорожает.
--
-- Retention 30 дней — как у task_events (Master §9, миграция 073): этого
-- срока хватает и для разбора «кто и когда ходил», и для счётчика лимита
-- (ему нужна последняя минута).
--
-- Уборка пакетная (p_batch) и повторяемая: одна транзакция на сотни тысяч
-- строк держала бы блокировки на всю таблицу. Крон ежедневный в 03:20 UTC
-- (не в 03:00 — там уже стоит gc-extension-tables из миграции 144).
-- ============================================================================

BEGIN;

-- Индекс под выборку «старше N дней»: без него DELETE сканирует всю
-- таблицу. Идемпотентно — индекс может появиться и из другой миграции.
CREATE INDEX IF NOT EXISTS idx_agent_tool_usage_created
  ON public.agent_tool_usage (created_at);

CREATE OR REPLACE FUNCTION public.gc_agent_tool_usage(
  p_retention_days int DEFAULT 30,
  p_batch int DEFAULT 20000,
  p_max_total int DEFAULT 500000
)
RETURNS int
LANGUAGE plpgsql
SET search_path = 'public'
AS $$
DECLARE
  v_deleted int := 0;
  v_tmp    int := 0;
BEGIN
  LOOP
    DELETE FROM public.agent_tool_usage
    WHERE id IN (
      SELECT id
      FROM public.agent_tool_usage
      WHERE created_at < now() - make_interval(days => p_retention_days)
      LIMIT p_batch
    );
    GET DIAGNOSTICS v_tmp = ROW_COUNT;
    v_deleted := v_deleted + v_tmp;
    EXIT WHEN v_tmp < p_batch OR v_deleted >= p_max_total;
  END LOOP;
  RETURN v_deleted;
END;
$$;

COMMENT ON FUNCTION public.gc_agent_tool_usage(int, int, int) IS
  'Retention 30d для журнала вызовов инструментов: пакетный hard-delete строк старше срока. Счётчику общего лимита нужна только последняя минута.';

REVOKE ALL ON FUNCTION public.gc_agent_tool_usage(int, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gc_agent_tool_usage(int, int, int) FROM anon;
REVOKE ALL ON FUNCTION public.gc_agent_tool_usage(int, int, int) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_agent_tool_usage(int, int, int) TO service_role;

-- Крон ежедневно в 03:20 UTC.
SELECT cron.unschedule('gc-agent-tool-usage')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'gc-agent-tool-usage');

SELECT cron.schedule(
  'gc-agent-tool-usage',
  '20 3 * * *',
  $$SELECT public.gc_agent_tool_usage()$$
);

COMMIT;
