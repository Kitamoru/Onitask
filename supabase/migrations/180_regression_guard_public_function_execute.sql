-- 180_regression_guard_public_function_execute.sql
--
-- Регресс-гард: не даёт новым функциям в схеме public снова получить
-- PUBLIC-EXECUTE (корень P0-инцидента, миграции 158-162/168/169).
--
-- КОНТЕКСТ (ФАКТ, боевая БД, 2026-12-19):
--   * Миграция 177 закрыла 6 SECURITY DEFINER функций с PUBLIC-EXECUTE.
--   * Миграция 179 закрыла оставшиеся 39 функций с PUBLIC-EXECUTE и
--     выдала явный search_path всем 45 anon-доступным функциям.
--   * Корень рецидива: CREATE FUNCTION выдаёт EXECUTE роли PUBLIC по
--     умолчанию (acldefault('f', owner) = {owner=X/owner, =X/owner}), а
--     ALTER DEFAULT PRIVILEGES ... REVOKE ... FROM PUBLIC этого НЕ убирает —
--     проверено на боевой БД в откатываемой транзакции: после команды новая
--     функция всё равно получает proacl с '=X'. Единственная работающая
--     мера — явный REVOKE EXECUTE ON FUNCTION <сигнатура> FROM PUBLIC.
--   * Значит без автоматики каждая следующая миграция с CREATE FUNCTION
--     в public снова открывает P0-класс.
--
-- ЧТО ДЕЛАЕТ МИГРАЦИЯ:
--   1) Создаёт event trigger на ddl_command_end. Для каждой новой функции
--      в public (CREATE FUNCTION и CREATE OR REPLACE FUNCTION):
--        * если автор не задал search_path — проставляет явный
--          'public', 'extensions', 'pg_temp' (pg_temp последним: он ищется
--          неявно первым, если его не указать явно; 'extensions' нужен для
--          оператора <=> для vector и для pg_trgm similarity);
--        * отзывает EXECUTE у PUBLIC, anon и authenticated;
--        * выдаёт EXECUTE сервису service_role.
--   2) Порядок важен: ddl_command_end срабатывает в конце оператора
--      CREATE, поэтому явный GRANT ... TO authenticated в той же миграции
--      выполняется ПОЗЖЕ и побеждает гард. Проверено на боевой БД:
--      новая функция с последующим GRANT получила
--      acl={postgres=X, service_role=X, authenticated=X}.
--   3) Авторский search_path не перетирается: гард проверяет proconfig и
--      проставляет путь только если его не было.
--   4) Функции вне public не трогаются (проверено: схема probe_other
--      осталась с acl=null).
--
-- ГДЕ ЖИВЁТ ФУНКЦИЯ ГАРДА:
--   Схема onitask_private (владелец postgres, у anon нет USAGE).
--   Сама функция — SECURITY DEFINER с SET search_path = '' (пустой путь
--   безопаснее: внутри используются только pg_catalog-функции).
--   EXECUTE у неё отозван у PUBLIC, anon и authenticated — вызывается
--   только через сам event trigger.
--
-- ТРЕБОВАНИЕ К БУДУЩИМ МИГРАЦИЯМ:
--   Любая новая функция в public, которую должен вызывать authenticated
--   (например RPC, доступный из приложения), требует явного
--   GRANT EXECUTE ON FUNCTION ... TO authenticated ПОСЛЕ CREATE.
--   Второй вариант — создавать такую функцию в другой схеме.
--
-- ИДЕМПОТЕНТНОСТЬ: CREATE OR REPLACE FUNCTION + DROP EVENT TRIGGER IF
-- EXISTS + CREATE EVENT TRIGGER — повторяемо.
--
-- ПРОВЕРЕНО на боевой БД в откатываемой транзакции (ROLLBACK): гард
-- закрывает новую функцию в public, не трогает чужую схему, не
-- перетирает явный search_path, уступает последующему GRANT, и
-- срабатывает на CREATE OR REPLACE.
BEGIN;

-- -----------------------------------------------------------------------------
-- Часть 1. Функция гарда.
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION onitask_private.guard_public_function_execute()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $guard$
DECLARE
  r      record;
  v_ident text;
  v_oid  oid;
  v_cfg  text[];
BEGIN
  FOR r IN
    SELECT d.object_identity AS ident
    FROM pg_event_trigger_ddl_commands() d
    WHERE d.command_tag IN ('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
      AND d.object_identity LIKE 'public.%'
  LOOP
    v_ident := r.ident;
    BEGIN
      -- object_identity из pg_event_trigger_ddl_commands() имеет вид
      -- 'public.fn(argtype, ...)'. to_regprocedure разбирает его в OID.
      v_oid := to_regprocedure(v_ident);
      IF v_oid IS NULL THEN
        RAISE NOTICE 'guard: cannot resolve %, skipped', v_ident;
        CONTINUE;
      END IF;

      -- Явный search_path автора не трогаем.
      SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_oid;
      IF v_cfg IS NULL OR NOT (v_cfg::text LIKE '%search_path%') THEN
        EXECUTE format(
          'ALTER FUNCTION %s SET search_path TO ''public'', ''extensions'', ''pg_temp''',
          v_ident
        );
      END IF;

      -- Закрываем PUBLIC-EXECUTE (корень P0) и доступ из браузера.
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated',
        v_ident
      );
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_ident);
    EXCEPTION WHEN others THEN
      RAISE NOTICE 'guard: skipped % (%)', v_ident, SQLERRM;
    END;
  END LOOP;
  RETURN;
END
$guard$;

-- Гард не должен быть вызываем извне: event trigger обращается к нему сам.
REVOKE EXECUTE ON FUNCTION onitask_private.guard_public_function_execute() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Часть 2. Установка event trigger.
-- -----------------------------------------------------------------------------

DROP EVENT TRIGGER IF EXISTS guard_public_function_execute;
CREATE EVENT TRIGGER guard_public_function_execute
  ON ddl_command_end
  EXECUTE FUNCTION onitask_private.guard_public_function_execute();
-- -----------------------------------------------------------------------------
-- Часть 3. Контрольный блок: гард обязан работать, иначе миграция
-- должна откатиться целиком (RAISE EXCEPTION прерывает транзакцию).
-- -----------------------------------------------------------------------------

DO $check$
DECLARE
  v_evt   int;
  v_acl   text;
  v_cfg   text;
  v_anon  boolean;
BEGIN
  -- (a) event trigger установлен и включён.
  SELECT count(*) INTO v_evt
  FROM pg_event_trigger
  WHERE evtname = 'guard_public_function_execute'
    AND evtevent = 'ddl_command_end'
    AND evtenabled <> 'D';
  IF v_evt <> 1 THEN
    RAISE EXCEPTION 'migration 180: event trigger guard_public_function_execute is not active';
  END IF;

  -- (b) функция гарда недоступна извне.
  SELECT p.proacl::text INTO v_acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'onitask_private'
    AND p.proname = 'guard_public_function_execute';
  IF v_acl IS NULL OR v_acl LIKE '%=X/%' OR v_acl LIKE '%anon=%' OR v_acl LIKE '%authenticated=%' THEN
    RAISE EXCEPTION 'migration 180: guard function must not be executable by PUBLIC/anon/authenticated (acl=%)', v_acl;
  END IF;

  -- (c) живой тест гарда: новая функция в public должна закрыться.
  --     Функция создаётся и удаляется внутри транзакции миграции; при
  --     откате транзакции не остаётся никаких следов.
  CREATE FUNCTION public.migration_180_guard_probe()
    RETURNS integer LANGUAGE sql AS $probe$ SELECT 1 $probe$;

  SELECT p.proacl::text INTO v_acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'migration_180_guard_probe';

  SELECT has_function_privilege('anon', p.oid, 'EXECUTE') INTO v_anon
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'migration_180_guard_probe';

  SELECT coalesce(array_to_string(p.proconfig, ','), '') INTO v_cfg
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'migration_180_guard_probe';

  IF v_anon THEN
    RAISE EXCEPTION 'migration 180: guard did not close the probe function for anon';
  END IF;
  IF v_acl IS NULL OR v_acl LIKE '%=X/%' THEN
    RAISE EXCEPTION 'migration 180: guard did not revoke PUBLIC EXECUTE from the probe function (acl=%)', v_acl;
  END IF;
  IF v_cfg NOT LIKE '%pg_temp%' THEN
    RAISE EXCEPTION 'migration 180: guard did not set search_path on the probe function (cfg=%)', v_cfg;
  END IF;

  DROP FUNCTION public.migration_180_guard_probe();
END
$check$;

COMMIT;

-- PostgREST должен перечитать схему: в его кэше ещё нет ни гарда,
-- ни изменившихся прав на функции.
NOTIFY pgrst, 'reload schema';
