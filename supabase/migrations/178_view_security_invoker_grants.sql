-- 178_view_security_invoker_grants.sql
--
-- Корректирующая миграция к 177: GRANT SELECT, необходимый для работы вьюх
-- с security_invoker = true.
--
-- Контекст: 177 перевела 8 вьюх public в режим security_invoker (чтобы они
-- проверяли RLS от имени вызывающего, а не от имени владельца postgres).
-- Побочный эффект: вьюха теперь требует, чтобы ВЫЗЫВАЮЩИЙ имел привилегии
-- на базовые таблицы, а не только на саму вьюху.
--
-- ФАКТ (боевая БД, PostgreSQL 17.6, снято до применения 178):
--   public.bottleneck_columns читает tracker.columns, workspace_settings, tasks.
--   У service_role НЕТ привилегии SELECT на tracker.columns — это единственный
--   объект в public/tracker без SELECT у service_role:
--     select n.nspname, c.relname from pg_class c join pg_namespace n ...
--     where c.relkind in ('r','v','m') and n.nspname in ('public','tracker')
--       and not has_table_privilege('service_role', c.oid, 'SELECT');
--     => {schema=tracker, relname=columns}
--   Полная карта зависимостей всех вьюх public (pg_rewrite -> pg_depend) даёт
--   ровно одну проблемную пару:
--     bottleneck_columns -> tracker.columns (svc_sel = false)
--   Остальные 11 вьюх public читаются под service_role без ошибок.
--
--   До 177 вьюха выполнялась от имени владельца (postgres) и обходила проверку
--   привилегий, поэтому 403 не проявлялся. После 177 (security_invoker=true)
--   PostgREST под ключом service_role отдаёт:
--     403 {code: 42501, message: permission denied for table columns}
--
-- Влияние: сломан прямой REST-запрос к public.bottleneck_columns под
-- service_role. Приложение её не читает (поиск по репозиторию:
-- bottleneck_columns встречается только в types/supabase.ts и в текстах
-- миграций; server-side код читает вьюхи attention_risk_pulse, review_backlog,
-- stuck_tasks, orphan_blockers, pending_escalations, waiting_agent_tasks — все
-- проверены, они работают), но таблица доступна через PostgREST, и это
-- регрессия относительно состояния до 177.
--
-- ЧТО НЕ ДЕЛАЕМ: не выдаём SELECT на tracker.columns ролям anon и
-- authenticated.
--   · У anon нет USAGE на схеме tracker и нет SELECT — доступ закрыт.
--   · У authenticated тоже нет USAGE/SELECT на tracker.columns. Дать ей
--     доступ = расширить поверхность и вернуть видимость содержимого
--     tracker.columns через вьюху (её RLS-политики не применялись, пока
--     вьюха работала от имени владельца). До 177 authenticated читал эту
--     вьюху как postgres — то есть видел колонки ЧУЖИХ воркспейсов; это был
--     тот же P0. Приложение authenticated-доступ к этой вьюхе не использует.
--   · service_role имеет rolbypassrls = true и USAGE на схеме tracker,
--     поэтому grant SELECT на tracker.columns даёт ровно то, что было до 177:
--     серверный код (service_role) читает вьюху без ограничений по RLS,
--     анонимный доступ остаётся закрытым.
--
-- Идемпотентно: повторный GRANT ничего не меняет.

GRANT SELECT ON TABLE tracker.columns TO service_role;

-- Контрольная проверка. Проверка доступа выполняется ИМЕННО как
-- service_role: set_config('role', ...) переключает роль в текущей
-- транзакции, поэтому проверка видит те же права, что и PostgREST.
DO $$
DECLARE
  v_view text;
  v_base text;
BEGIN
  -- (a) service_role должен читать вьюху (иначе PostgREST отдаст 403).
  BEGIN
    PERFORM set_config('role', 'service_role', true);
    PERFORM 1 FROM public.bottleneck_columns LIMIT 1;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION '178: service_role не может прочитать public.bottleneck_columns: %', SQLERRM;
  END;

  -- (b) anon не должен получить SELECT на tracker.columns.
  IF has_table_privilege('anon', 'tracker.columns', 'SELECT') THEN
    RAISE EXCEPTION '178: anon не должен иметь SELECT на tracker.columns';
  END IF;

  -- (c) authenticated не должен получить SELECT на tracker.columns.
  IF has_table_privilege('authenticated', 'tracker.columns', 'SELECT') THEN
    RAISE EXCEPTION '178: authenticated не должен иметь SELECT на tracker.columns';
  END IF;

  -- (d) у service_role SELECT должен быть, и вьюха — с security_invoker.
  IF NOT has_table_privilege('service_role', 'tracker.columns', 'SELECT') THEN
    RAISE EXCEPTION '178: у service_role нет SELECT на tracker.columns';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'bottleneck_columns'
      AND c.reloptions::text LIKE '%security_invoker=true%'
  ) THEN
    RAISE EXCEPTION '178: public.bottleneck_columns без security_invoker=true';
  END IF;
END $$;

-- PostgREST должен увидеть новый GRANT.
NOTIFY pgrst, 'reload schema';
