-- 187: запас по таймауту RPC-бандлов (было 1500 мс внутри функций).
--
-- ЗАЧЕМ. ФАКТ (20.12.2026, логи Production, 21:33 MSK): RPC-бандлы упали с
-- SQLSTATE 57014 (statement_timeout) — по одному вызову get_workspace_core и
-- get_attention_bundle. Тогда breaker открывал окно degraded на 60 с, и все
-- чтения доски отдавали 503 целую минуту при живой БД.
--
-- Сами функции быстрые: pg_stat_statements — get_workspace_core mean 84,6 /
-- max 142,6 мс; get_attention_bundle mean 45,6 / max 89,2 мс; роут целиком
-- took=41-140 мс. То есть 1500 мс — это потолок, который любой медленный
-- момент (холодный кэш после простоя, параллельная нагрузка) превращает в
-- отказ. Запас в 5 с при измеренных 30-143 мс ничего не стоит.
--
-- КАК. ALTER FUNCTION ... SET перекрывает SET statement_timeout из тела
-- функции: значение хранится в pg_proc.proconfig, и ALTER заменяет запись по
-- тому же ключу. Ниже — самопроверка: если после ALTER ожидаемого значения
-- нет, миграция падает и откатывается (громко, а не молча).

ALTER FUNCTION public.get_workspace_core(bigint, uuid[], uuid)
  SET statement_timeout = '5000ms';

ALTER FUNCTION public.get_workspace_metrics(bigint, uuid)
  SET statement_timeout = '5000ms';

ALTER FUNCTION public.get_board_counts_bundle(bigint, uuid[])
  SET statement_timeout = '5000ms';

ALTER FUNCTION public.get_attention_bundle(bigint, uuid[])
  SET statement_timeout = '5000ms';

-- Самопроверка: во всех четырех функциях statement_timeout = 5000ms.
DO $check$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ')
  INTO bad
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('get_workspace_core','get_workspace_metrics','get_board_counts_bundle','get_attention_bundle')
    AND NOT COALESCE(p.proconfig @> ARRAY['statement_timeout=5000ms'], false);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'statement_timeout not applied to: %', bad;
  END IF;
END
$check$;
