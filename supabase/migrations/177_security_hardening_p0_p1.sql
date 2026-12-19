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
--
-- ПОЛНОТА (сверка с боевой БД, aclexplode + grantee=0): SECURITY DEFINER-функций
-- с EXECUTE у PUBLIC ровно ШЕСТЬ, а не пять. Шестая —
-- public.trg_cancel_calendar_reminder() (триггер trg_calendar_reminder_cancel на
-- calendar_events AFTER DELETE): SECURITY DEFINER + "=X/postgres" + явные гранты
-- anon/authenticated. Через /rest/v1/rpc/ она недоступна (trigger-функцию нельзя
-- вызвать как SELECT), но это тот же класс дефекта, и закрывать его надо здесь.
-- Отзыв EXECUTE не ломает срабатывание триггера: привилегия проверяется при
-- CREATE TRIGGER, а не при выполнении.
--
-- Тип vector квалифицирован схемой (extensions.vector): идентификатор типа в
-- сигнатуре резолвится по search_path СЕССИИ, а не функции. Если миграцию
-- применят в сессии без extensions в search_path, unqualified 'vector' даст
-- "type vector does not exist". Схемная квалификация убирает зависимость.

REVOKE EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.search_tasks_semantic(extensions.vector, uuid[], integer, double precision) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.trg_cancel_calendar_reminder() FROM PUBLIC;

-- Явные гранты: только service_role. REVOKE FROM anon/authenticated делаем
-- отдельно, чтобы результат не зависел от того, был ли ранее явный грант.
REVOKE EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.search_tasks_semantic(extensions.vector, uuid[], integer, double precision) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.trg_cancel_calendar_reminder() FROM anon, authenticated;

GRANT EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.search_tasks_semantic(extensions.vector, uuid[], integer, double precision) TO service_role;

-- Корневая причина рецидива: CREATE FUNCTION по умолчанию даёт EXECUTE роли
-- PUBLIC (acldefault('f', owner) = {owner=X/owner, =X/owner}), и миграции
-- 158/159/160/161/162/168/169 пересоздавали функции через DROP + CREATE, из-за
-- чего грант service_role терялся, а PUBLIC-грант возвращался. Именно так
-- появился P0-1.
--
-- ВАЖНО (проверено на боевой БД, PostgreSQL 17.6):
--   ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC
-- НЕ ЗАКРЫВАЕТ рецидив. Проверено в откатываемой транзакции: после этой
-- команды новая функция всё равно получает proacl = {=X/postgres, ...}, и
-- has_function_privilege('anon', <new_fn>, 'EXECUTE') = true.
-- Причина: pg_default_acl для (public, postgres, 'f') не содержит записи PUBLIC
-- (=X), а базовый PUBLIC-EXECUTE подмешивается при CREATE FUNCTION поверх
-- default ACL. Аналогично не помогает и REVOKE ... FROM anon, authenticated
-- в default ACL: default ACL становится {postgres=X/postgres,
-- service_role=X/postgres}, но у новой функции всё равно появляется =X/postgres,
-- и anon сохраняет EXECUTE.
--
-- ЧТО РЕАЛЬНО РАБОТАЕТ (проверено на боевой БД):
--   1) явный REVOKE EXECUTE ON FUNCTION <сигнатура> FROM PUBLIC — применён
--      выше ко всем шести SD-функциям; это и есть основная защита;
--   2) ALTER DEFAULT PRIVILEGES ... REVOKE TRUNCATE, TRIGGER, REFERENCES,
--      MAINTAIN ON TABLES FROM anon, authenticated — работает для новых
--      таблиц (проверено: у таблицы, созданной после команды, все четыре
--      привилегии у anon = false);
--   3) для новых функций единственная работающая мера — явный REVOKE EXECUTE
--      ON FUNCTION ... FROM PUBLIC в той же миграции, что создаёт функцию.
--      Чтобы это не зависело от дисциплины автора, добавьте проверку в CI
--      (регекс по CREATE FUNCTION без последующего REVOKE) — это отдельная
--      задача, здесь она только зафиксирована.
--
-- Ниже — best-effort: default ACL для таблиц, чтобы НОВЫЕ таблицы не
-- получали от anon/authenticated привилегии, которые RLS не покрывает.
-- На уже существующие таблицы это не влияет (их правит часть 4).
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, TRIGGER, REFERENCES, MAINTAIN ON TABLES FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Часть 2: search_path с явным pg_temp в КОНЦЕ пути
-- ---------------------------------------------------------------------------
--
-- При search_path, НЕ содержащем pg_temp явно, временная схема ищется
-- неявно ПЕРВОЙ. Роль TEMP на базе имеет PUBLIC (datacl =Tc/postgres), значит
-- аноним может создать временный объект и подменить таблицу/функцию внутри
-- SECURITY DEFINER-функции. Явный pg_temp В КОНЦЕ пути переносит его поиск
-- в конец и закрывает подмену.
--
-- ВАЖНО — синтаксис: SET search_path TO 'a', 'b' (элементы отдельными
-- литералами) и SET search_path TO 'a, b' (ОДИН литерал со схемой с именем
-- "a, b") — это РАЗНЫЕ вещи. Ниже везде используется первый вариант.
--
-- search_tasks_semantic: оператор '<=>' для типа vector живёт в схеме
-- extensions (pg_operator: oprnamespace=extensions, oprleft=extensions.vector)
-- и резолвится ТОЛЬКО если extensions в search_path. Без него функция падает
-- с 42883 "operator does not exist: extensions.vector <=> extensions.vector".
-- search_tasks_lexical: в теле extensions.similarity(...) — явная схемная
-- квалификация, но путь оставляем прежним + pg_temp, чтобы не зависеть от
-- того, что тело перепишут.
--
-- Остальные три функции используют только явно квалифицированные имена
-- (public.tasks, public.workspaces, public.task_relations,
-- public.workspace_settings, public.agent_events) — extensions им не нужен.
--
-- Идемпотентно: ALTER FUNCTION ... SET перезаписывает значение, повторный
-- прогон безвреден.

ALTER FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb, boolean) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.check_and_decrement_quota(uuid, text, integer, text) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.search_tasks_lexical(uuid[], text, integer) SET search_path TO 'public', 'extensions', 'pg_temp';
ALTER FUNCTION public.search_tasks_semantic(extensions.vector, uuid[], integer, double precision) SET search_path TO 'public', 'extensions', 'pg_temp';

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
--
-- ДОП к аудиту:
--   · условие выборки проверяет ОБЕ роли (anon и authenticated), а не только
--     anon — иначе объект, у которого привилегия есть лишь у authenticated,
--     остался бы непочиненным (на момент аудита наборы совпадали: 15 = 15);
--   · relkind расширен до ('r','v','m','p','f') — сегодня в public только
--     r и v, но правило не должно ломаться на matview/партиционированной
--     таблице, созданной позже;
--   · MAINTAIN (PG15+) — из того же дефолтного набора Supabase (в ACL виден
--     флаг 'm'), даёт право запускать VACUUM/ANALYZE. Отзываем на таблицах;
--     MAINTAIN — привилегия таблиц, не вьюх.

DO $$
DECLARE
  obj     text;
  objid   oid;
  objkind text;
BEGIN
  FOR objid, obj, objkind IN
    SELECT c.oid, c.relname, c.relkind::text
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
      AND (
        has_table_privilege('anon', c.oid, 'REFERENCES')
        OR has_table_privilege('anon', c.oid, 'TRIGGER')
        OR has_table_privilege('anon', c.oid, 'TRUNCATE')
        OR has_table_privilege('anon', c.oid, 'MAINTAIN')
        OR has_table_privilege('authenticated', c.oid, 'REFERENCES')
        OR has_table_privilege('authenticated', c.oid, 'TRIGGER')
        OR has_table_privilege('authenticated', c.oid, 'TRUNCATE')
        OR has_table_privilege('authenticated', c.oid, 'MAINTAIN')
      )
  LOOP
    EXECUTE format('REVOKE REFERENCES ON TABLE public.%I FROM anon, authenticated', obj);
    EXECUTE format('REVOKE TRIGGER ON TABLE public.%I FROM anon, authenticated', obj);
    EXECUTE format('REVOKE TRUNCATE ON TABLE public.%I FROM anon, authenticated', obj);
    IF objkind IN ('r', 'p', 'f') THEN
      EXECUTE format('REVOKE MAINTAIN ON TABLE public.%I FROM anon, authenticated', obj);
    END IF;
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
-- owner_id обязан совпадать с auth.uid() вызывающего.
--
-- workspaces_insert_service_role ОСТАЁТСЯ: у service_role rolbypassrls = true,
-- RLS для него не проверяется вовсе, поэтому политика для него избыточна —
-- но она делает намерение явным и защищает от отключения BYPASSRLS.
-- Конфликта нет: роли anon / authenticated / service_role не пересекаются,
-- permissive-политики одного и того же INSERT объединяются через OR, а
-- условия для них различаются.
--
-- Серверный код (src/app/api/workspaces/route.ts:627-636) вставляет доску с
-- явно переданным owner_id через service_role — RLS для него не проверяется,
-- новая политика не мешает. Онбординг (src/app/api/init/route.ts) досок не
-- создаёт: он делает INSERT в profiles и вызывает accept_invite_link.
--
-- ДОП: вставка доски от имени authenticated (owner_id = auth.uid()) пройдёт
-- RLS, но упадёт на триггере trg_init_task_counter — он пишет в
-- workspace_task_counters, где политика service_role_only_task_counters
-- (FOR ALL TO service_role). Это fail-closed и правильно; прикладного пути
-- с таким доступом в проекте нет.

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
  -- (a) Ни одна SECURITY DEFINER функция в public не должна иметь EXECUTE у PUBLIC.
  --     Проверка через aclexplode: grantee = 0 — это PUBLIC (в pg_class.relacl
  --     запись PUBLIC выглядит как "=X/postgres" и не видна в has_*_privilege
  --     по роли, поэтому её надо разбирать именно так).
  SELECT string_agg(fn, ', ') INTO bad
  FROM (
    SELECT n.nspname || '.' || p.proname AS fn
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef
      AND p.prokind = 'f'
      AND EXISTS (
        SELECT 1
        FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
        WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
      )
  ) s;

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: EXECUTE у PUBLIC остался у SECURITY DEFINER функций: %', bad;
  END IF;

  -- (b) У пяти целевых функций EXECUTE не должно быть ни у anon, ни у authenticated.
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

  -- (c) service_role должен сохранить EXECUTE на все пять.
  SELECT string_agg(x, ', ') INTO bad
  FROM (
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS x
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('agent_find_tasks', 'agent_list_tasks_by_column',
                        'check_and_decrement_quota', 'search_tasks_lexical',
                        'search_tasks_semantic')
      AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
  ) s;

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: потерян EXECUTE у service_role: %', bad;
  END IF;

  -- (d) search_path всех пяти должен быть задан и ЯВНО заканчиваться pg_temp.
  SELECT string_agg(p.proname, ', ') INTO bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('agent_find_tasks', 'agent_list_tasks_by_column',
                      'check_and_decrement_quota', 'search_tasks_lexical',
                      'search_tasks_semantic')
    AND (
      p.proconfig IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM unnest(p.proconfig) AS cfg
        WHERE cfg ~ '^search_path=.*,[[:space:]]*pg_temp$'
      )
    );

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: search_path без явного pg_temp в конце: %', bad;
  END IF;

  -- (e) Все вьюхи public должны быть с security_invoker.
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('v', 'm')
    AND (c.reloptions::text IS NULL OR c.reloptions::text NOT LIKE '%security_invoker=true%');

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: вьюхи без security_invoker: %', bad;
  END IF;

  -- (f) TRUNCATE/TRIGGER/REFERENCES не должны остаться у anon/authenticated.
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
    AND (
      has_table_privilege('anon', c.oid, 'TRUNCATE')
      OR has_table_privilege('authenticated', c.oid, 'TRUNCATE')
      OR has_table_privilege('anon', c.oid, 'TRIGGER')
      OR has_table_privilege('authenticated', c.oid, 'TRIGGER')
      OR has_table_privilege('anon', c.oid, 'REFERENCES')
      OR has_table_privilege('authenticated', c.oid, 'REFERENCES')
      OR (c.relkind IN ('r', 'p', 'f')
          AND (has_table_privilege('anon', c.oid, 'MAINTAIN')
               OR has_table_privilege('authenticated', c.oid, 'MAINTAIN')))
    );

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: TRUNCATE/TRIGGER/REFERENCES всё ещё доступны: %', bad;
  END IF;

  -- (g) workspaces: INSERT-политики для anon быть не должно, а для
  --     authenticated — только с привязкой owner_id к auth.uid().
  SELECT string_agg(policyname, ', ') INTO bad
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'workspaces'
    AND cmd = 'INSERT'
    AND 'anon' = ANY(roles);

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '177: осталась INSERT-политика workspaces для anon: %', bad;
  END IF;

  SELECT string_agg(with_check, ' | ') INTO bad
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'workspaces'
    AND cmd = 'INSERT'
    AND 'authenticated' = ANY(roles);

  IF bad IS NULL OR bad NOT LIKE '%auth.uid()%' THEN
    RAISE EXCEPTION '177: INSERT-политика workspaces для authenticated не привязана к auth.uid(): %',
      COALESCE(bad, '(нет)');
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Часть 7: PostgREST должен увидеть новые привилегии
-- ---------------------------------------------------------------------------
--
-- PostgREST кэширует схему (в т.ч. права EXECUTE на функции) в schema cache
-- и перечитывает её по NOTIFY или по таймауту. Без перезагрузки кэша аноним
-- может продолжать дёргать /rest/v1/rpc/* ещё какое-то время после
-- применения миграции — то есть окно, ради закрытия которого всё и делалось.
-- NOTIFY идемпотентен и ничего не меняет в данных.

NOTIFY pgrst, 'reload schema';
