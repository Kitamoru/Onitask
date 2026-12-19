-- 181_drop_unused_requested_at.sql
--
-- Удаление единственного доказанно мёртвого пустого столбца из выборки
-- «пустые таблицы и столбцы» (Production, 2026-12-19).
--
-- ОБЪЕКТ: public.task_enrichments.requested_at (timestamptz, NULL-по-умолчанию).
--
-- ФАКТ (снято с боевой БД, отчёт docs/audit/empty-tables-columns-2026-12-19.md):
--   * столбец объявлен в 001_init.sql:382; без NOT NULL, DEFAULT, индекса,
--     CHECK, FK;
--   * pg_depend: 0 зависимостей на столбец;
--   * pg_proc.prosrc: 0 функций, содержащих 'requested_at';
--   * pg_get_viewdef: 0 вьюх, содержащих 'requested_at';
--   * pg_policy / pg_constraint / pg_index: 0 упоминаний;
--   * task_enrichments: 81 строка, во всех requested_at IS NULL;
--   * репозиторий: только types/supabase.ts (автогенерируемый) и 001_init.sql;
--     в runtime-коде (src/, lib/, supabase/functions/) — 0 упоминаний;
--   * INSERT/UPDATE в task_enrichments (enrich-task, create-task, tasks/route,
--     tasks/[id]/route) payload 'requested_at' не содержат.
--
-- ИДЕМПОТЕНТНОСТЬ: IF EXISTS + DO-блоки. Повторный прогон — no-op.
--
-- FAIL-CLOSED: если в момент применения в столбце появились данные — миграция
-- падает с ошибкой, а не удаляет их молча. Осознанный выбор: деструктивная
-- операция без проверки содержимого опаснее пустого столбца.
--
-- ТРАНЗАКЦИЯ: файл самодостаточен (BEGIN/COMMIT), как 179 и 180. Если раннер
-- выполнит файл не в одной транзакции (например psql -f без --single-transaction),
-- то RAISE EXCEPTION на шаге 1 откатит уже выполненный DROP — а при BEGIN
-- внутри файла этого не произойдёт. NOTIFY pgrst в конце нужен, чтобы PostgREST
-- перечитал схему: в его кэше ещё есть удалённый столбец.
--
-- ВАЖНО (дефект, найден на ревью и исправлен): контрольный блок НЕ должен
-- требовать непустой task_enrichments. Ни одна миграция не вставляет строки в
-- эту таблицу (проверено grep по supabase/migrations: только CREATE TABLE в
-- 001_init.sql:361) — на свежей БД (shadow/local db reset) таблица пуста, и
-- проверка «строк > 0» обрушила бы миграцию там, где чистить нечего.
-- Проверяется только то, что важно для деструктивной операции: столбец
-- удалён, таблица на месте и читается.
--
-- НЕ ЗАТРАГИВАЕТ: RLS-политики task_enrichments (service_role_only),
-- триггеры (у task_enrichments их нет). ИСХОДЯЩИЕ FK самой task_enrichments
-- (task_id → tasks.id, workspace_id → workspaces.id) не затрагиваются:
-- удаляется один столбец, не таблица. Входящих FK на task_enrichments нет
-- вовсе (pg_constraint WHERE confrelid = 'public.task_enrichments' — 0 строк),
-- поэтому каскадного удаления не будет.
--
-- Связь с миграцией 180 (регресс-гард на CREATE FUNCTION): этот файл не
-- создаёт и не заменяет функций в public — гард не срабатывает. ALTER TABLE
-- не является 'CREATE FUNCTION'/'GRANT', поэтому guard_public_function_execute
-- (ddl_command_end) на этом DDL ничего не делает.

BEGIN;

-- ----------------------------------------------------------------------------
-- Шаг 1. Fail-closed проверка: столбец существует и в нём нет данных.
-- ----------------------------------------------------------------------------
DO $guard$
DECLARE
  v_table regclass;
  v_exists boolean;
  v_nonnull bigint;
BEGIN
  v_table := to_regclass('public.task_enrichments');

  IF v_table IS NULL THEN
    RAISE NOTICE '181: public.task_enrichments отсутствует — пропуск';
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = v_table
      AND attname = 'requested_at'
      AND attnum > 0
      AND NOT attisdropped
  ) INTO v_exists;

  IF NOT v_exists THEN
    RAISE NOTICE '181: task_enrichments.requested_at уже отсутствует — пропуск';
    RETURN;
  END IF;

  EXECUTE 'SELECT count(*) FROM public.task_enrichments WHERE requested_at IS NOT NULL'
    INTO v_nonnull;

  IF v_nonnull > 0 THEN
    RAISE EXCEPTION
      '181: task_enrichments.requested_at содержит % ненулевых значений — удаление отменено',
      v_nonnull;
  END IF;

  RAISE NOTICE '181: task_enrichments.requested_at пуст (все значения NULL) — удаляем';
END
$guard$;

-- ----------------------------------------------------------------------------
-- Шаг 2. Удаление столбца.
--
-- Динамический ALTER: таблицы может не быть вовсе (идемпотентность на БД,
-- где task_enrichments не создавалась), и статичный ALTER в этом случае упал
-- бы с ошибкой 42P01 вместо no-op.
-- ----------------------------------------------------------------------------
DO $drop$
BEGIN
  IF to_regclass('public.task_enrichments') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.task_enrichments DROP COLUMN IF EXISTS requested_at';
  END IF;
END
$drop$;

-- ----------------------------------------------------------------------------
-- Шаг 3. Контрольный блок: столбец отсутствует, таблица на месте и читается.
--
-- Количество строк НЕ проверяется: см. предупреждение в шапке миграции.
-- ----------------------------------------------------------------------------
DO $check$
DECLARE
  v_table regclass;
  v_exists boolean;
  v_rows bigint;
BEGIN
  v_table := to_regclass('public.task_enrichments');

  IF v_table IS NULL THEN
    RAISE NOTICE '181: public.task_enrichments отсутствует — проверка не требуется';
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = v_table
      AND attname = 'requested_at'
      AND attnum > 0
      AND NOT attisdropped
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION '181: task_enrichments.requested_at всё ещё существует после DROP';
  END IF;

  -- Таблица должна остаться читаемой: DROP COLUMN не удаляет строки, но
  -- проверка ловит случай, если подменено на DROP TABLE.
  EXECUTE 'SELECT count(*) FROM public.task_enrichments' INTO v_rows;

  RAISE NOTICE '181: OK — столбец удалён, task_enrichments на месте (строк: %)', v_rows;
END
$check$;

COMMIT;

-- PostgREST должен перечитать схему: в его кэше ещё есть удалённый столбец.
NOTIFY pgrst, 'reload schema';
