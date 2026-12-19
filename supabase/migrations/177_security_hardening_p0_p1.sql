-- 177_security_hardening_p0_p1.sql
--
-- P0+P1: закрыть анонимный доступ к данным и привилегии, которые RLS не покрывает.
--
-- Контекст (отчёт: docs/audit/db-security-audit-2026-12-19.md):
--   · 5 функций SECURITY DEFINER имели EXECUTE у роли PUBLIC (дефолт Postgres) —
--     миграции только GRANT'или TO service_role и ни разу не REVOKE'или FROM PUBLIC.
--     Анонимный клиент читал задачи ЧУЖИХ воркспейсов через /rest/v1/rpc/*.
--   · 8 вьюх без security_invoker => выполнялись от имени postgres и обходили RLS
--     базовых таблиц (аноним видел task_count по чужим доскам и названия задач).
--   · anon имел TRUNCATE на 4 таблицы — RLS не покрывает TRUNCATE.
--   · workspaces: три permissive INSERT-политики; anon-вставка проходила RLS и
--     падала только на триггере init_task_counter (чужая таблица).
--
-- Все перечисленные RPC вызываются ТОЛЬКО из server-side кода с ключом
-- service_role (lib/shared/mcpAuth.ts, lib/shared/opsTransport.ts,
-- lib/domain/agent/*, src/app/api/search/route.ts, supabase/functions/task-search).
-- Браузерного клиента, который дёргает эти функции напрямую, нет (проверено).
-- Поэтому отзыв EXECUTE у anon/authenticated прикладной код не ломает.

-- ---------------------------------------------------------------------------
-- 1. Часть 1: EXECUTE у PUBLIC → только service_role
-- ---------------------------------------------------------------------------
--
-- Миграции 160/161/162 пересоздали эти функции через DROP FUNCTION + CREATE
-- FUNCTION (менялась сигнатура). CREATE FUNCTION выдаёт EXECUTE роли PUBLIC по
-- умолчанию, а GRANT ... TO service_role поверх этого не убирает PUBLIC —
-- поэтому ACL содержал "=X/postgres" рядом с явными грантами.

REVOKE EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.search_tasks_semantic(vector, uuid[], integer, double precision) FROM PUBLIC;

-- Явные гранты: только service_role. REVOKE FROM anon/authenticated делаем
-- отдельно, чтобы результат не зависел от того, был ли ранее явный грант.
REVOKE EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.search_tasks_semantic(vector, uuid[], integer, double precision) FROM anon, authenticated;

GRANT EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.search_tasks_semantic(vector, uuid[], integer, double precision) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Часть 2: search_path без pg_temp у этих же функций
-- ---------------------------------------------------------------------------
--
-- При search_path, НЕ содержащем pg_temp явно, временная схема ищется
-- неявно ПЕРВОЙ. Роль TEMP на базе имеет PUBLIC (datacl =Tc/postgres), значит
-- аноним может создать временный объект и подменить таблицу/функцию внутри
-- SECURITY DEFINER-функции. Явный pg_temp В КОНЦЕ пути закрывает это.
--
-- Идемпотентно: ALTER FUNCTION ... SET перезаписывает значение, повторный
-- прогон безвреден.

ALTER FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) SET search_path TO 'public, pg_temp';
ALTER FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) SET search_path TO 'public, pg_temp';
ALTER FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) SET search_path TO 'public, pg_temp';
ALTER FUNCTION public.search_tasks_lexical(uuid[], text, integer) SET search_path TO 'public, pg_temp';
ALTER FUNCTION public.search_tasks_semantic(vector, uuid[], integer, double precision) SET search_path TO 'public, pg_temp';

-- ---------------------------------------------------------------------------
-- 3. Часть 3: 8 вьюх без security_invoker
-- ---------------------------------------------------------------------------
--
-- Вьюха без security_invoker выполняется с правами владельца (postgres) и
-- потому обходит RLS базовых таблиц. security_invoker=true заставляет
-- проверять RLS от имени вызывающего.
--
-- В репозитории ALTER VIEW / security_invoker не встречается НИ РАЗУ — 4
-- вьюхи с этим флагом (duplicate_tasks, handoff_chain, pending_escalations,
-- velocity_drop) были поправлены вручную через Dashboard. Поэтому здесь
-- фиксируем флаг миграцией, чтобы он не потерялся при следующем
-- CREATE OR REPLACE VIEW.

ALTER VIEW public.attention_risk_pulse SET (security_invoker = true);
ALTER VIEW public.bottleneck_columns SET (security_invoker = true);
ALTER VIEW public.orphan_blockers SET (security_invoker = true);
ALTER VIEW public.overloaded_workers SET (security_invoker = true);
ALTER VIEW public.review_backlog SET (security_invoker = true);
ALTER VIEW public.stale_blocked SET (security_invoker = true);
ALTER VIEW public.stuck_tasks SET (security_invoker = true);
ALTER VIEW public.waiting_agent_tasks SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- 4. Часть 4: TRUNCATE/TRIGGER/REFERENCES у anon и authenticated
-- ---------------------------------------------------------------------------
--
-- Дефолтные гранты Supabase дали anon/authenticated полный набор привилегий
-- на все таблицы public. TRUNCATE RLS НЕ покрывает: проверено, что
-- "set local role anon; truncate public.agent_tool_usage;" проходил.
-- Приложению эти привилегии не нужны — все записи идут через service_role.

REVOKE TRUNCATE ON TABLE public.agent_tool_usage FROM anon, authenticated;
REVOKE TRUNCATE ON TABLE public.attention_item_state FROM anon, authenticated;
REVOKE TRUNCATE ON TABLE public.calendar_event_invitations FROM anon, authenticated;
REVOKE TRUNCATE ON TABLE public.mcp_idempotency_keys FROM anon, authenticated;

REVOKE TRIGGER ON TABLE public.agent_tool_usage FROM anon, authenticated;
REVOKE TRIGGER ON TABLE public.attention_item_state FROM anon, authenticated;
REVOKE TRIGGER ON TABLE public.calendar_event_invitations FROM anon, authenticated;
REVOKE TRIGGER ON TABLE public.mcp_idempotency_keys FROM anon, authenticated;

REVOKE REFERENCES ON TABLE public.agent_tool_usage FROM anon, authenticated;
REVOKE REFERENCES ON TABLE public.attention_item_state FROM anon, authenticated;
REVOKE REFERENCES ON TABLE public.calendar_event_invitations FROM anon, authenticated;
REVOKE REFERENCES ON TABLE public.mcp_idempotency_keys FROM anon, authenticated;

-- REFERENCES/TRIGGER/TRUNCATE дефолтными грантами Supabase выданы 15
-- объектам public: 4 таблицы (agent_tool_usage, attention_item_state,
-- calendar_event_invitations, mcp_idempotency_keys) и 11 вьюх. RLS их не
-- закрывает, и в приложении эти привилегии не используются — отзываем у
-- всех, чтобы правило не зависело от того, что кто-то добавит новый объект.
--
-- Обход через relkind IN ('r','v'): привилегии висят и на вьюхах.

DO $$
DECLARE
  obj text;
BEGIN
  FOR obj IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'v')
      AND (has_table_privilege('anon', c.oid, 'REFERENCES')
           OR has_table_privilege('anon', c.oid, 'TRIGGER')
           OR has_table_privilege('anon', c.oid, 'TRUNCATE'))
  LOOP
    EXECUTE format('REVOKE REFERENCES ON TABLE public.%I FROM anon, authenticated', obj);
    EXECUTE format('REVOKE TRIGGER ON TABLE public.%I FROM anon, authenticated', obj);
    EXECUTE format('REVOKE TRUNCATE ON TABLE public.%I FROM anon, authenticated', obj);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Часть 5: workspaces — одна INSERT-политика вместо трёх
-- ---------------------------------------------------------------------------
--
-- workspaces_insert_anon + workspaces_insert_own + workspaces_insert_service_role —
-- три PERMISSIVE политики на один и тот же INSERT. Правила permissive
-- объединяются через OR, поэтому политика для anon фактически разрешала
-- вставку любому (условие owner_id IS NOT NULL). Фактически вставка
-- падала не на RLS, а на триггере init_task_counter, который пишет в
-- workspace_task_counters (политика только для service_role) — то есть
-- блокировка держалась на побочном эффекте чужой таблицы.
--
-- Оставляем одну политику с явной привязкой владельца к сессии:
-- owner_id обязан совпадать с auth.uid() вызывающего. Для service_role
-- (auth.uid() = NULL) условие не выполняется, поэтому отдельная
-- service_role-политика остаётся нужной.

DROP POLICY IF EXISTS workspaces_insert_anon ON public.workspaces;

DROP POLICY IF EXISTS workspaces_insert_own ON public.workspaces;

CREATE POLICY workspaces_insert_own ON public.workspaces
  FOR INSERT
  TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

COMMENT ON POLICY workspaces_insert_own ON public.workspaces IS
  '177: была workspaces_insert_own (owner_id IS NOT NULL) + workspaces_insert_anon + workspaces_insert_service_role — три permissive INSERT-политики. Оставлена одна с owner_id = auth.uid(): чужим owner_id доска не создаётся.';

-- ---------------------------------------------------------------------------
-- 6. Часть 6: контрольная проверка (только SELECT-ы, ничего не меняет)
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(x, ', ') INTO bad
  FROM (
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS x
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('agent_find_tasks', 'agent_list_tasks_by_column',
                        'check_and_decrement_quota', 'search_tasks_lexical',
                        'search_tasks_semantic')
      AND (has_function_privilege('anon', p.oid, 'EXECUTE')
           OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  ) s;

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: EXECUTE всё ещё выдан anon/authenticated: %', bad;
  END IF;

  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'v'
    AND (c.reloptions::text IS NULL OR c.reloptions::text NOT LIKE '%security_invoker=true%');

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: вьюхи без security_invoker: %', bad;
  END IF;

  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'v')
    AND has_table_privilege('anon', c.oid, 'TRUNCATE');

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: TRUNCATE всё ещё доступен anon: %', bad;
  END IF;
END $$;
