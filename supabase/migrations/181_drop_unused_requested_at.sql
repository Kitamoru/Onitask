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
-- ИДЕМПОТЕНТНОСТЬ: IF EXISTS + DO-блок. Повторный прогон — no-op.
--
-- FAIL-CLOSED: если в момент применения в столбце появились данные — миграция
-- падает с ошибкой, а не удаляет их молча. Осознанный выбор: деструктивная
-- операция без проверки содержимого опаснее пустого столбца.
--
-- НЕ ЗАТРАГИВАЕТ: RLS-политики task_enrichments (service_role_only),
-- триггеры (у task_enrichments их нет), входящие FK (их на столбец нет —
-- cascade не сработает). FK других таблиц на task_enrichments (task_id,
-- workspace_id) не затрагиваются: удаляется один столбец, не таблица.
--
-- Связь с миграцией 180 (регресс-гард на CREATE FUNCTION): этот файл не
-- создаёт и не заменяет функций в public — гард не срабатывает. ALTER TABLE
-- не является 'CREATE FUNCTION'/'GRANT', поэтому guard_public_function_execute
-- (ddl_command_end) на этом DDL ничего не делает.
--
-- ----------------------------------------------------------------------------
-- Шаг 1. Fail-closed проверка: столбец существует и в нём нет данных.
-- ----------------------------------------------------------------------------
DO $guard$
DECLARE
  v_exists boolean;
  v_nonnull bigint;
  v_rows bigint;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.task_enrichments'::regclass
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

  EXECUTE 'SELECT count(*) FROM public.task_enrichments' INTO v_rows;

  RAISE NOTICE '181: task_enrichments.requested_at пуст (строк в таблице: %, все NULL) — удаляем',
    v_rows;
END
$guard$;

-- ----------------------------------------------------------------------------
-- Шаг 2. Удаление столбца.
-- ----------------------------------------------------------------------------
ALTER TABLE public.task_enrichments DROP COLUMN IF EXISTS requested_at;

-- ----------------------------------------------------------------------------
-- Шаг 3. Контрольный блок: столбец отсутствует, живые строки на месте.
-- ----------------------------------------------------------------------------
DO $check$
DECLARE
  v_exists boolean;
  v_rows bigint;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.task_enrichments'::regclass
      AND attname = 'requested_at'
      AND attnum > 0
      AND NOT attisdropped
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION '181: task_enrichments.requested_at всё ещё существует после DROP';
  END IF;

  EXECUTE 'SELECT count(*) FROM public.task_enrichments' INTO v_rows;

  IF v_rows = 0 THEN
    RAISE EXCEPTION '181: task_enrichments неожиданно пуста (0 строк) — ожидались живые строки';
  END IF;

  RAISE NOTICE '181: OK — столбец удалён, task_enrichments осталась с % строками', v_rows;
END
$check$;
