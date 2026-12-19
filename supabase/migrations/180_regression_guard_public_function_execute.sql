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
--     умолчанию (acldefault('f', owner) = {owner=X/owner, =X/owner}), и
--     ALTER DEFAULT PRIVILEGES ... REVOKE ... FROM PUBLIC этого НЕ убирает —
--     проверено на боевой БД: после команды новая функция всё равно
--     получает proacl с '=X'. Единственная работающая мера — явный
--     REVOKE EXECUTE ON FUNCTION <сигнатура> FROM PUBLIC.
--   * Значит без автоматики каждая следующая миграция с CREATE FUNCTION
--     в public снова открывает P0-класс.
--
-- МЕХАНИЗМ (три слоя, каждый закрывает свой класс):
--
--   Слой 1. ALTER DEFAULT PRIVILEGES в схеме public:
--     REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated.
--     Убирает из default ACL роли postgres гранты anon/authenticated,
--     поэтому новая функция в public больше не достаётся браузерным
--     ролям. Проверено на боевой БД: после команды у новой функции
--     proacl = {=X, postgres=X, service_role=X} — без anon/authenticated.
--     (Грант PUBLIC остаётся — его default ACL не убирает, см. слой 2.)
--
--   Слой 2. Event trigger на ddl_command_end. Для каждой новой или
--     пересозданной функции в public (CREATE FUNCTION, CREATE OR
--     REPLACE FUNCTION):
--
--     Каждый шаг гарда (REVOKE / GRANT / ALTER / проверка остаточного риска)
--     выполняется в СВОЕМ блоке с EXCEPTION. Это принципиально: в PL/pgSQL
--     блок с обработчиком ошибок откатывается целиком при любом
--     исключении внутри, поэтому общий обработчик откатил бы уже
--     выполненный REVOKE EXECUTE ... FROM PUBLIC вместе с упавшим GRANT —
--     и fail-open вернулся бы. Внешнего обработчика ошибок у гарда нет
--     намеренно: непредвиденная ошибка вне раздельных скоупов валит
--     DDL-транзакцию (fail-closed) — это безопаснее, чем оставить
--     функцию с PUBLIC-EXECUTE.
--        * REVOKE EXECUTE ... FROM PUBLIC — единственная мера против
--          '=X' (слой 1 его не снимает);
--        * GRANT EXECUTE ... TO service_role — все серверные вызовы
--          приложения идут через service_role;
--        * если автор не задал search_path — проставляет явный
--          'public', 'extensions', 'pg_temp' (pg_temp последним: он
--          ищется неявно первым, если не указать явно; 'extensions' нужен
--          для оператора <=> у vector и для pg_trgm similarity);
--        * явный грант authenticated НЕ трогает: он бывает намеренным
--          (public.task_full_id, public.send_alert_immediate,
--          public.get_task_feed) и должен переживать CREATE OR REPLACE;
--        * явный грант anon снимается — это тот же P0-класс, что и
--          PUBLIC-EXECUTE (функция, вызываемая из браузера без входа).
--          Снятие выполняет grant-scan (см. ниже), а не основной путь:
--          основной путь закрывает anon слоем 1 (default ACL).
--
--   Слой 2a. Обход через отдельный GRANT. Основной путь (слой 2)
--     срабатывает только на CREATE FUNCTION / CREATE OR REPLACE FUNCTION.
--     Явный GRANT EXECUTE ... TO PUBLIC, выполненный ПОСЛЕ CREATE, в него
--     не попадает — ФАКТ: у события GRANT в pg_event_trigger_ddl_commands()
--     нет ни OID цели, ни её схемы, ни object_identity (только
--     command_tag='GRANT' и object_type='FUNCTION'), поэтому определить
--     адресата по событию невозможно. Поэтому после ЛЮБОГО GRANT на FUNCTION
--     гард сканирует все функции public и снимает EXECUTE у PUBLIC
--     (grantee=0 в aclexplode) и у явно выданного anon (grantee = OID роли
--     anon — различимо от PUBLIC, ФАКТ). Явный грант authenticated при этом
--     сохраняется.
--
--     Следствие (осознанное): ограничить ветку GRANT схемой public нельзя
--     (у события нет схемы цели), поэтому GRANT на функцию в любой схеме
--     запускает полный скан public. Стоимость: O(N) на грант, где N —
--     число функций public; массовый DDL (сотни функций) даёт O(N^2).
--     На текущем состоянии N = 112, массовый DDL в этом проекте не
--     практикуется.
--
--   Слой 3. Контрольный DO-блок в конце миграции: если гард не
--     сработал — миграция откатывается целиком (RAISE EXCEPTION).
--
-- ПОЧЕМУ НЕЛЬЗЯ РАЗЛИЧИТЬ CREATE И CREATE OR REPLACE ПО command_tag
--   (ФАКТ, боевая БД): pg_event_trigger_ddl_commands().command_tag для
--   CREATE OR REPLACE FUNCTION тоже равен 'CREATE FUNCTION'. Различить
--   можно только по d.command, но это тип pg_ddl_command, который
--   нельзя привести к тексту. Поэтому гард не опирается на tag.
--   Вместо этого используется факт (ФАКТ, боевая БД): PostgreSQL
--   СОХРАНЯЕТ acl при CREATE OR REPLACE FUNCTION. Значит если гард не
--   трогает anon/authenticated, явный GRANT автора переживает
--   пересоздание функции, а новая функция всё равно остаётся закрытой
--   для браузерных ролей (слой 1 убрал их из default ACL, слой 2 снял
--   PUBLIC).
--
-- ПОЧЕМУ ГАРД НЕ ТРОГАЕТ anon/authenticated (иначе ломается прод)
--   Три функции в public намеренно доступны authenticated:
--     public.task_full_id(uuid)          — зовут 9 триггеров на tasks
--                                          под ролью вызывающего;
--     public.send_alert_immediate(...)   — зовёт триггер notify_handoff_chain;
--     public.get_task_feed(uuid, ...)    — роут src/app/api/tasks/[id]/comments/route.ts:75.
--   Если гард отнимал бы эти права при CREATE OR REPLACE, то любая
--   будущая правка task_full_id молча сломала бы запись задач, и
--   миграция при этом выглядела бы «зелёной».
--
-- ГДЕ ЖИВЁТ ФУНКЦИЯ ГАРДА:
--   Схема onitask_private (владелец postgres, у anon нет USAGE).
--   Функции гарда — SECURITY DEFINER с SET search_path = '' (пустой путь
--   безопаснее: внутри используются только pg_catalog-функции).
--   EXECUTE у них отозван у PUBLIC, anon и authenticated — вызываются
--   только через сам event trigger.
--
-- ВНИМАНИЕ: USAGE на схеме onitask_private у authenticated НЕ отзываем.
--   На эту схему ссылаются 38 RLS-политик (onitask_private.user_workspace_ids(),
--   is_workspace_admin(), can_edit_task() и др.) — отзыв USAGE сломал бы
--   чтение и запись для всех авторизованных пользователей. Доступ к
--   функциям гарда закрываем на уровне самих функций (EXECUTE).
--
-- ДИАГНОСТИКА:
--   Сбои гарда (в т.ч. «функция принадлежит не postgres» — тогда
--   REVOKE/ALTER недоступны) пишутся в onitask_private.guard_audit и
--   дополнительно выдаются как WARNING. Раньше ошибка проглатывалась
--   через NOTICE — тихий fail-open, из-за которого функция оставалась
--   с PUBLIC-EXECUTE, то есть ровно тот класс дефекта, ради которого
--   гард и написан.
--
-- НАБЛЮДАЕМОСТЬ:
--   public.guard_health_snapshot() отдаёт JSON со снимком состояния.
--   Базовые значения после выкатки (ФАКТ): public_exec=0, anon_reach=0,
--   auth_reach=3 (три намеренные функции выше), mutable_search_path=0,
--   guard_audit_rows=0, guard_active=true. Порог "auth_reach=0" дал бы
--   ложную тревогу — норма для этого счётчика = 3.
--
-- ОСТАТОЧНЫЙ РИСК:
--   default ACL роли supabase_admin в public выдаёт EXECUTE anon и
--   authenticated (ФАКТ). Изменить чужие default ACL postgres не может
--   (не суперпользователь). Если функцию в public создаст не postgres,
--   гард не сможет отозвать у неё права — это попадёт в guard_audit и
--   в WARNING. Все 112 существующих функций public принадлежат postgres
--   (ФАКТ), миграции репозитория выполняются от postgres.
--
-- ТРЕБОВАНИЕ К БУДУЩИМ МИГРАЦИЯМ:
--   Любая новая функция в public, которую должен вызывать authenticated
--   (например RPC, доступный из приложения), требует явного
--   GRANT EXECUTE ON FUNCTION ... TO authenticated ПОСЛЕ CREATE.
--   Второй вариант — создавать такую функцию в другой схеме.
--   Приватные вызовы (onitask_private.*) — только с полной квалификацией:
--   шаблон search_path гарда приватную схему не включает.
--
-- ИДЕМПОТЕНТНОСТЬ: ALTER DEFAULT PRIVILEGES (REVOKE идемпотентен) +
-- CREATE OR REPLACE FUNCTION + CREATE TABLE IF NOT EXISTS +
-- DROP EVENT TRIGGER IF EXISTS + CREATE EVENT TRIGGER — повторяемо.
--
-- ПРОВЕРЕНО на боевой БД в откатываемой транзакции (ROLLBACK): гард
-- закрывает PUBLIC-EXECUTE у новой функции, выдаёт service_role,
-- ставит search_path, не трогает чужие схемы и объекты расширений,
-- не снимает явный GRANT автора при CREATE OR REPLACE, не ломает
-- явный search_path автора и срабатывает на DDL внутри DO-блока.
BEGIN;

-- -----------------------------------------------------------------------------
-- Часть 0. Приватная схема, таблица аудита и починка default ACL.
-- -----------------------------------------------------------------------------

CREATE SCHEMA IF NOT EXISTS onitask_private AUTHORIZATION postgres;

CREATE TABLE IF NOT EXISTS onitask_private.guard_audit (
  id          bigserial PRIMARY KEY,
  ts          timestamptz NOT NULL DEFAULT now(),
  ident       text NOT NULL,
  command_tag text,
  error       text
);

REVOKE ALL ON TABLE onitask_private.guard_audit FROM PUBLIC, anon, authenticated;

-- Мониторинг должен видеть журнал сбоев гарда: service_role читает таблицу
-- аудита, остальные роли — нет. Схему onitask_private service_role и так
-- использует (USAGE есть), поэтому достаточно прав на саму таблицу.
GRANT SELECT ON TABLE onitask_private.guard_audit TO service_role;

-- Слой 1: новая функция в public больше не достаётся браузерным ролям.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- Часть 1. Функция гарда.
--
-- Вынесена отдельной функцией, чтобы обработчик ошибок не требовал
-- CONTINUE внутри блока с EXCEPTION (PL/pgSQL это запрещает).
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION onitask_private.guard_log_failure(p_ident text, p_tag text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $log$
BEGIN
  INSERT INTO onitask_private.guard_audit(ts, ident, command_tag, error)
  VALUES (now(), p_ident, p_tag, p_error);
EXCEPTION WHEN others THEN
  -- Не даём сбой логирования замаскировать исходную ошибку.
  NULL;
END
$log$;

REVOKE EXECUTE ON FUNCTION onitask_private.guard_log_failure(text, text, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION onitask_private.guard_revoke_public_execute()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $scan$
DECLARE
  r      record;
  v_cnt  integer := 0;
  v_err  text;
BEGIN
  -- Ищем функции public, у которых появился EXECUTE для PUBLIC или для anon.
  -- Основной путь (CREATE FUNCTION) закрывает гард точечно; этот сканер
  -- закрывает обход через отдельный GRANT — событие GRANT не даёт OID цели
  -- (ФАКТ: classid/objid/object_identity у GRANT = null), поэтому после
  -- любого GRANT на FUNCTION проверяем весь public.
  --
  -- PUBLIC отличаем по grantee = 0, anon — по grantee = OID роли anon
  -- (ФАКТ: в aclexplode публичный грант даёт grantee=0, а грант роли —
  -- её OID). Явный грант authenticated НЕ трогаем: он бывает намеренным
  -- (task_full_id, send_alert_immediate, get_task_feed).
  FOR r IN
    SELECT p.oid,
           n.nspname AS schema,
           p.proname AS name,
           pg_get_function_identity_arguments(p.oid) AS args,
           EXISTS (
             SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
             WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
           ) AS has_public,
           EXISTS (
             SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
             WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')
               AND a.privilege_type = 'EXECUTE'
           ) AS has_anon
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (
        EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
        )
        OR EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')
            AND a.privilege_type = 'EXECUTE'
        )
      )
  LOOP
    BEGIN
      IF r.has_public THEN
        EXECUTE format(
          'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM PUBLIC',
          r.schema, r.name, r.args
        );
      END IF;
      IF r.has_anon THEN
        EXECUTE format(
          'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM anon',
          r.schema, r.name, r.args
        );
      END IF;
      v_cnt := v_cnt + 1;
    EXCEPTION WHEN others THEN
      v_err := SQLERRM;
      PERFORM onitask_private.guard_log_failure(
        r.schema || '.' || r.name || '(' || r.args || ')',
        'GRANT',
        'revoke PUBLIC/anon (grant-scan) failed: ' || v_err
      );
    END;
  END LOOP;
  RETURN v_cnt;
END
$scan$;

REVOKE EXECUTE ON FUNCTION onitask_private.guard_revoke_public_execute() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION onitask_private.guard_apply_one(p_oid oid, p_ident text, p_tag text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply$
DECLARE
  v_oid    oid;
  v_schema text;
  v_name   text;
  v_args   text;
  v_cfg    text[];
  v_err    text;
BEGIN
  -- OID берём напрямую из pg_event_trigger_ddl_commands().objid: разбор
  -- object_identity через to_regprocedure ненадёжен (у функции с аргументом
  -- DEFAULT идентичность неоднозначна, и OID не разрешится).
  v_oid := p_oid;

  SELECT n.nspname, p.proname INTO v_schema, v_name
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.oid = v_oid;

  IF v_oid IS NULL OR v_schema IS DISTINCT FROM 'public' THEN
    RAISE WARNING 'guard: not a public function (%), skipped', p_ident;
    RETURN;
  END IF;

  -- Сигнатуру берём из каталога, а не из object_identity: object_identity
  -- может содержать 'DEFAULT ...' (для аргументов со значением по
  -- умолчанию), а такой текст не принимается в REVOKE/GRANT.
  v_args := pg_get_function_identity_arguments(v_oid);

  -- Каждый шаг — в собственном блоке с EXCEPTION. В PL/pgSQL весь блок
  -- с обработчиком ошибок откатывается целиком при любом исключении
  -- внутри, поэтому общий обработчик откатил бы уже выполненный REVOKE
  -- вместе с упавшим GRANT — и fail-open вернулся бы (см. ревью,
  -- MAJOR раунда 2). Раздельные скоупы дают нужное свойство: сбой
  -- шага 2 или 3 не отменяет закрытие PUBLIC-EXECUTE из шага 1.

  -- 1) Главное: закрываем PUBLIC-EXECUTE (корень P0). Грант PUBLIC
  --    не снимается через default ACL, поэтому только явный REVOKE.
  BEGIN
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM PUBLIC',
      v_schema, v_name, v_args
    );
  EXCEPTION WHEN others THEN
    v_err := SQLERRM;
    PERFORM onitask_private.guard_log_failure(p_ident, p_tag,
      'REVOKE EXECUTE FROM PUBLIC failed: ' || v_err);
    RAISE WARNING 'guard: REVOKE PUBLIC failed for %: %', p_ident, v_err;
  END;

  -- 2) service_role — все серверные вызовы приложения идут через него.
  BEGIN
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION %I.%I(%s) TO service_role',
      v_schema, v_name, v_args
    );
  EXCEPTION WHEN others THEN
    v_err := SQLERRM;
    PERFORM onitask_private.guard_log_failure(p_ident, p_tag,
      'GRANT EXECUTE TO service_role failed: ' || v_err);
    RAISE WARNING 'guard: GRANT to service_role failed for %: %', p_ident, v_err;
  END;

  -- 3) Явный search_path автора не трогаем.
  BEGIN
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_oid;
    IF v_cfg IS NULL OR NOT (v_cfg::text LIKE '%search_path%') THEN
      EXECUTE format(
        'ALTER FUNCTION %I.%I(%s) SET search_path TO ''public'', ''extensions'', ''pg_temp''',
        v_schema, v_name, v_args
      );
    END IF;
  EXCEPTION WHEN others THEN
    v_err := SQLERRM;
    PERFORM onitask_private.guard_log_failure(p_ident, p_tag,
      'ALTER FUNCTION ... SET search_path failed: ' || v_err);
    RAISE WARNING 'guard: setting search_path failed for %: %', p_ident, v_err;
  END;

  -- 4) Детектор остаточного риска: если после обработки функция всё ещё
  --    достижима для anon, значит у неё есть явный грант anon (гард снимает
  --    только PUBLIC) либо её создала роль с другим default ACL
  --    (у supabase_admin в default ACL public есть anon=X, а изменить
  --    default ACL чужой роли postgres не может). Это не повод ронять DDL,
  --    но повод записать случай в audit и поднять WARNING.
  --
  --    Проверяем ТОЛЬКО anon: наличие EXECUTE у authenticated бывает
  --    намеренным (task_full_id, send_alert_immediate, get_task_feed), и
  --    такой случай — не дефект, а авторское решение.
  -- Шаг 4 изолирован, как шаги 1-3: ошибка здесь не должна
  -- отменять уже выполненное закрытие PUBLIC-EXECUTE.
  BEGIN
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      PERFORM onitask_private.guard_log_failure(p_ident, p_tag,
        'residual: function is still executable by anon '
        '(likely created by a role other than postgres)');
      RAISE WARNING 'guard: residual risk for %: still executable by anon', p_ident;
    END IF;
  EXCEPTION WHEN others THEN
    v_err := SQLERRM;
    PERFORM onitask_private.guard_log_failure(p_ident, p_tag,
      'residual check failed: ' || v_err);
    RAISE WARNING 'guard: residual check failed for %: %', p_ident, v_err;
  END;
END
$apply$;

CREATE OR REPLACE FUNCTION onitask_private.guard_public_function_execute()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $guard$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT d.object_identity AS ident, d.command_tag AS tag, d.objid AS oid,
           d.object_type AS objtype
    FROM pg_event_trigger_ddl_commands() d
    WHERE (d.command_tag IN ('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
           AND d.classid = 'pg_proc'::regclass
           AND d.schema_name = 'public'
           AND NOT d.in_extension)
       OR (d.command_tag = 'GRANT' AND d.object_type = 'FUNCTION')
  LOOP
    IF r.tag = 'GRANT' THEN
      -- Обход через отдельный GRANT: у события GRANT нет OID цели,
      -- поэтому снимаем PUBLIC-EXECUTE со всех функций public.
      PERFORM onitask_private.guard_revoke_public_execute();
    ELSE
      PERFORM onitask_private.guard_apply_one(r.oid, r.ident, r.tag);
    END IF;
  END LOOP;
  RETURN;
END
$guard$;

-- Гард не должен быть вызываем извне: event trigger обращается к нему сам.
REVOKE EXECUTE ON FUNCTION onitask_private.guard_apply_one(oid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION onitask_private.guard_public_function_execute() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Часть 2. Установка event trigger.
-- -----------------------------------------------------------------------------

DROP EVENT TRIGGER IF EXISTS guard_public_function_execute;
CREATE EVENT TRIGGER guard_public_function_execute
  ON ddl_command_end
  EXECUTE FUNCTION onitask_private.guard_public_function_execute();

-- -----------------------------------------------------------------------------
-- Часть 2a. Внешний путь чтения состояния гарда.
--
-- Таблица onitask_private.guard_audit живёт в приватной схеме, которую
-- PostgREST не экспонирует, поэтому из приложения её не прочитать.
-- Функция-снимок в public даёт наблюдаемость: её читает service_role
-- через PostgREST (обычный серверный вызов), а гард закрывает её от
-- PUBLIC/anon/authenticated сам — как и любую новую функцию в public.
--
-- Функция SECURITY DEFINER (владелец postgres), потому что читать
-- таблицу аудита и каталог pg_proc должна она, а не вызывающий.
-- search_path = '' — внутри только pg_catalog.
--
-- Создаётся ПОСЛЕ установки event trigger: гард обязан обработать её
-- на общих основаниях, а не получать исключительные права.
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.guard_health_snapshot()
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $snap$
DECLARE
  v_public_exec int;
  v_anon_reach   int;
  v_auth_reach   int;
  v_mutable_sp   int;
  v_audit_rows   int;
BEGIN
  SELECT count(*) INTO v_public_exec
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    );

  SELECT count(*) INTO v_anon_reach
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE');

  SELECT count(*) INTO v_auth_reach
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND has_function_privilege('authenticated', p.oid, 'EXECUTE');

  SELECT count(*) INTO v_mutable_sp
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND COALESCE(array_to_string(p.proconfig, ','), '') NOT LIKE '%search_path%';

  SELECT count(*) INTO v_audit_rows FROM onitask_private.guard_audit;

  RETURN json_build_object(
    'ts', now(),
    'public_exec', v_public_exec,
    'anon_reach', v_anon_reach,
    'auth_reach', v_auth_reach,
    'mutable_search_path', v_mutable_sp,
    'guard_audit_rows', v_audit_rows,
    'guard_active', (
      SELECT count(*) > 0 FROM pg_event_trigger
      WHERE evtname = 'guard_public_function_execute' AND evtenabled <> 'D'
    ),
    'recent_guard_failures', (
      SELECT COALESCE(json_agg(json_build_object(
        'ts', ts, 'ident', ident, 'error', error) ORDER BY ts DESC), '[]'::json)
      FROM (SELECT ts, ident, error FROM onitask_private.guard_audit
            ORDER BY ts DESC LIMIT 10) s
    )
  );
END
$snap$;

-- Страховка: явный отзыв, даже если гард по какой-то причине не
-- сработал бы на этой функции. GRANT service_role делает гард.
REVOKE EXECUTE ON FUNCTION public.guard_health_snapshot() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_health_snapshot() TO service_role;

-- -----------------------------------------------------------------------------
-- Часть 3. Контрольный блок: гард обязан работать, иначе миграция
-- должна откатиться целиком (RAISE EXCEPTION прерывает транзакцию).
--
-- Публичный грант определяется структурой ACL (aclexplode, grantee = 0 —
-- это PUBLIC), а не подстрокой: подстрока '=X/' матчит и владельческую
-- запись postgres=X/postgres.
-- -----------------------------------------------------------------------------

DO $check$
DECLARE
  v_evt  int;
  v_oid  oid;
  v_acl  aclitem[];
  v_cfg  text;
  v_audit_before int;
BEGIN
  -- Снимок числа записей аудита ДО проверок: записи, накопленные в
  -- прошлых применениях миграции, не должны валить повторный прогон.
  SELECT count(*) INTO v_audit_before FROM onitask_private.guard_audit;

  -- (a) event trigger установлен и включён.
  SELECT count(*) INTO v_evt
  FROM pg_event_trigger
  WHERE evtname = 'guard_public_function_execute'
    AND evtevent = 'ddl_command_end'
    AND evtenabled <> 'D';
  IF v_evt <> 1 THEN
    RAISE EXCEPTION 'migration 180: event trigger guard_public_function_execute is not active';
  END IF;

  -- (b) функции гарда недоступны извне. Проверяем все три:
  --     guard_public_function_execute (обработчик события),
  --     guard_apply_one (применение правил), guard_log_failure (аудит).
  FOR v_oid IN
    SELECT p.oid
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'onitask_private'
      AND p.proname IN ('guard_public_function_execute', 'guard_apply_one',
                        'guard_log_failure', 'guard_revoke_public_execute')
  LOOP
    SELECT p.proacl INTO v_acl FROM pg_proc p WHERE p.oid = v_oid;
    IF EXISTS (SELECT 1 FROM aclexplode(COALESCE(v_acl, acldefault('f', (SELECT p.proowner FROM pg_proc p WHERE p.oid = v_oid)))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'migration 180: guard function must not be executable by PUBLIC (oid=%, acl=%)', v_oid, v_acl::text;
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE')
       OR has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'migration 180: guard function must not be executable by anon/authenticated (oid=%)', v_oid;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'onitask_private'
        AND p.proname IN ('guard_public_function_execute', 'guard_apply_one',
                          'guard_log_failure', 'guard_revoke_public_execute')) <> 4 THEN
    RAISE EXCEPTION 'migration 180: not all guard functions are present';
  END IF;

  -- (c) живой тест: новая функция в public должна закрыться.
  --     Функция создаётся и удаляется внутри транзакции миграции; при
  --     откате транзакции не остаётся никаких следов.
  CREATE FUNCTION public.migration_180_guard_probe()
    RETURNS integer LANGUAGE sql AS $probe$ SELECT 1 $probe$;

  SELECT p.oid, p.proacl INTO v_oid, v_acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'migration_180_guard_probe';

  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'migration 180: probe function was not created';
  END IF;
  IF EXISTS (SELECT 1 FROM aclexplode(COALESCE(v_acl, acldefault('f', (SELECT p.proowner FROM pg_proc p WHERE p.oid = v_oid)))) a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard did not revoke PUBLIC EXECUTE from the probe function (acl=%)', v_acl::text;
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard did not close the probe function for anon';
  END IF;
  IF has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard did not close the probe function for authenticated';
  END IF;
  SELECT coalesce(array_to_string(p.proconfig, ','), '') INTO v_cfg
  FROM pg_proc p WHERE p.oid = v_oid;
  IF v_cfg NOT LIKE '%pg_temp%' THEN
    RAISE EXCEPTION 'migration 180: guard did not set search_path on the probe function (cfg=%)', v_cfg;
  END IF;

  -- (d) CREATE OR REPLACE не должен отнимать EXECUTE у authenticated:
  --     иначе правка public.task_full_id тихо сломала бы триггеры.
  GRANT EXECUTE ON FUNCTION public.migration_180_guard_probe() TO authenticated;
  CREATE OR REPLACE FUNCTION public.migration_180_guard_probe()
    RETURNS integer LANGUAGE sql AS $probe$ SELECT 1 $probe$;

  IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: CREATE OR REPLACE dropped EXECUTE for authenticated';
  END IF;
  SELECT p.proacl INTO v_acl FROM pg_proc p WHERE p.oid = v_oid;
  IF EXISTS (SELECT 1 FROM aclexplode(COALESCE(v_acl, acldefault('f', (SELECT p.proowner FROM pg_proc p WHERE p.oid = v_oid)))) a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: CREATE OR REPLACE left PUBLIC EXECUTE on the probe function (acl=%)', v_acl::text;
  END IF;

  -- (g) функция-снимок существует и доступна только service_role.
  --     OID выносим в переменную: иначе проверка прошла бы вакуумно,
  --     если бы снимка не было (has_function_privilege от NULL вернул бы
  --     NULL, и IF не сработал бы).
  SELECT p.oid INTO v_oid
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'guard_health_snapshot';
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'migration 180: guard_health_snapshot was not created';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard_health_snapshot must not be executable by anon/authenticated';
  END IF;
  IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard_health_snapshot must be executable by service_role';
  END IF;

  -- (f) обход через отдельный GRANT ... TO PUBLIC перекрыт.
  --     Событие GRANT не даёт OID цели, поэтому гард после любого GRANT
  --     на FUNCTION сканирует public и снимает PUBLIC-EXECUTE.
  CREATE FUNCTION public.migration_180_grant_probe()
    RETURNS integer LANGUAGE sql AS $probe$ SELECT 1 $probe$;
  GRANT EXECUTE ON FUNCTION public.migration_180_grant_probe() TO PUBLIC;
  GRANT EXECUTE ON FUNCTION public.migration_180_grant_probe() TO anon;

  SELECT p.oid, p.proacl INTO v_oid, v_acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'migration_180_grant_probe';
  IF EXISTS (SELECT 1 FROM aclexplode(COALESCE(v_acl, acldefault('f', (SELECT p.proowner FROM pg_proc p WHERE p.oid = v_oid)))) a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard did not revoke PUBLIC EXECUTE granted explicitly (acl=%)', v_acl::text;
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'migration 180: guard did not revoke explicit anon EXECUTE (acl=%)', v_acl::text;
  END IF;
  DROP FUNCTION public.migration_180_grant_probe();

  -- (e) гард не должен оставить следов сбоя в рамках ЭТОЙ транзакции.
  IF (SELECT count(*) FROM onitask_private.guard_audit) > v_audit_before THEN
    RAISE EXCEPTION 'migration 180: guard recorded failures during migration (see onitask_private.guard_audit)';
  END IF;

  DROP FUNCTION public.migration_180_guard_probe();
END
$check$;

COMMIT;

-- PostgREST должен перечитать схему: в его кэше ещё нет ни гарда,
-- ни изменившихся прав на функции.
NOTIFY pgrst, 'reload schema';
