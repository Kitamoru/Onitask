-- 182_task_column_history_actor.sql
--
-- Актор перемещения в task_column_history: убрать мёртвый столбец metadata и
-- зафиксировать инвариант, по которому актора можно проставить однозначно.
--
-- ОБЪЕКТЫ:
--   1) public.task_column_history.metadata (jsonb, NULL-по-умолчанию) — удалить.
--   2) UNIQUE-индекс (task_id, task_version) — инвариант «одна строка истории
--      на одну версию задачи».
--
-- ФАКТ (снято с боевой БД, отчёт docs/audit/task-column-history-actor-2026-12-19.md):
--   * task_column_history: 365 строк; metadata IS NOT NULL — 0; moved_by IS NOT
--     NULL — 0; task_version IS NULL — 0.
--   * Писателей metadata нет: единственный писатель — триггер
--     record_task_column_move, он вставляет (task_id, from_column, to_column,
--     task_version). В pg_proc.prosrc нет ни одной функции, пишущей в эту
--     таблицу, кроме него.
--   * Читателей metadata нет: get_task_feed (лента активности) читает
--     h.moved_by, h.from_column, h.to_column; metadata в выдаче не участвует.
--   * В репозитории metadata упоминается только в docs/onitask_mcp_contract_.md:263
--     («reason → task_column_history.metadata») — обещание контракта, которое
--     никогда не было реализовано. Причина агента и сейчас пишется, но в
--     agent_events.metadata (см. logAgentEvent в moveTask/handoffTask).
--   * Дублей (task_id, task_version) нет — инвариант уже держится на данных.
--
-- ЗАЧЕМ ИНВАРИАНТ (task_id, task_version):
--   Версия в строке истории — это версия задачи ПОСЛЕ перемещения:
--   bump_task_version (BEFORE UPDATE на tasks) делает NEW.version := OLD.version + 1
--   и срабатывает раньше record_task_column_move (алфавитный порядок имён
--   триггеров: trg_bump_task_version < trg_record_task_column_move).
--   Поэтому по (task_id, task_version) перемещение находится однозначно —
--   именно по этому ключу приложение проставляет moved_by отдельным UPDATE
--   (lib/shared/taskMoveActor.ts). UNIQUE-индекс делает этот ключ гарантией
--   на уровне БД, а не соглашением: иначе UPDATE актора мог бы задеть сразу
--   две строки и приписать чужое перемещение.
--
--   Риск, который индекс снимает: если бы версия не инкрементировалась при
--   UPDATE, две записи истории получили бы одну версину. Индекс превратил бы
--   такое в ошибку 23505 на INSERT в триггере, то есть в явный отказ вместо
--   тихой путаницы в аудите. Сегодня инкремент безусловный (см. тело
--   bump_task_version), поэтому штатной работы это не ломает.
--
-- FAIL-CLOSED:
--   * удаление metadata — только если в столбце нет ненулевых значений
--     (на свежей БД, где таблица пуста, проверка тоже проходит: считаются
--     ненулевые значения, а не строки);
--   * создание UNIQUE-индекса — только если дублей нет; при дублях миграция
--     падает, а не создаёт индекс с ошибкой и не оставляет историю в
--     неоднозначном состоянии.
--
-- ТРАНЗАКЦИЯ: файл самодостаточен (BEGIN/COMMIT), как 179/180/181.
-- CREATE UNIQUE INDEX (без CONCURRENTLY) внутри транзакции допустим.
--
-- НЕ ЗАТРАГИВАЕТ: RLS-политики task_column_history (SELECT для authenticated),
-- триггер записи истории, индексы по moved_by (idx_task_column_history_moved_by,
-- idx_task_column_history_moved_by_date — после починки moved_by они снова
-- работают), FK moved_by → workers(id) и task_id → tasks(id).
--
-- Связь с миграцией 180 (регресс-гард на CREATE FUNCTION): этот файл не
-- создаёт и не заменяет функций в public — гард не срабатывает.

BEGIN;

-- ----------------------------------------------------------------------------
-- Шаг 1. Fail-closed: metadata должна быть пустой (все значения NULL).
-- ----------------------------------------------------------------------------
DO $guard$
DECLARE
  v_table regclass;
  v_exists boolean;
  v_nonnull bigint;
BEGIN
  v_table := to_regclass('public.task_column_history');

  IF v_table IS NULL THEN
    RAISE NOTICE '182: public.task_column_history отсутствует — пропуск';
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = v_table
      AND attname = 'metadata'
      AND attnum > 0
      AND NOT attisdropped
  ) INTO v_exists;

  IF NOT v_exists THEN
    RAISE NOTICE '182: task_column_history.metadata уже отсутствует — пропуск';
    RETURN;
  END IF;

  EXECUTE 'SELECT count(*) FROM public.task_column_history WHERE metadata IS NOT NULL'
    INTO v_nonnull;

  IF v_nonnull > 0 THEN
    RAISE EXCEPTION
      '182: task_column_history.metadata содержит % ненулевых значений — удаление отменено',
      v_nonnull;
  END IF;

  RAISE NOTICE '182: task_column_history.metadata пуст (все значения NULL) — удаляем';
END
$guard$;

-- ----------------------------------------------------------------------------
-- Шаг 2. Удаление мёртвого столбца metadata.
--
-- Динамический ALTER: таблицы может не быть вовсе (идемпотентность).
-- ----------------------------------------------------------------------------
DO $drop$
BEGIN
  IF to_regclass('public.task_column_history') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.task_column_history DROP COLUMN IF EXISTS metadata';
  END IF;
END
$drop$;

-- ----------------------------------------------------------------------------
-- Шаг 3. Fail-closed: дублей (task_id, task_version) быть не должно.
--
-- Проверка идёт по данным, а не по наличию индекса: индекс мог быть удалён
-- вручную, а дубль — появиться. Считаем только непустые версии: строки с
-- task_version IS NULL (их быть не должно, но инвариант на них не распространяется)
-- в пару не входят.
-- ----------------------------------------------------------------------------
DO $dups$
DECLARE
  v_dups bigint;
BEGIN
  IF to_regclass('public.task_column_history') IS NULL THEN
    RAISE NOTICE '182: public.task_column_history отсутствует — проверка дублей не требуется';
    RETURN;
  END IF;

  EXECUTE $q$
    SELECT count(*) FROM (
      SELECT task_id, task_version
      FROM public.task_column_history
      WHERE task_version IS NOT NULL
      GROUP BY task_id, task_version
      HAVING count(*) > 1
    ) d
  $q$ INTO v_dups;

  IF v_dups > 0 THEN
    RAISE EXCEPTION
      '182: в task_column_history есть % пар (task_id, task_version) с дублями — UNIQUE-индекс не создаётся',
      v_dups;
  END IF;

  RAISE NOTICE '182: дублей (task_id, task_version) нет';
END
$dups$;

-- ----------------------------------------------------------------------------
-- Шаг 4. UNIQUE-индекс на инвариант (task_id, task_version).
--
-- Частичный (WHERE task_version IS NOT NULL): строки без версии (их быть не
-- должно) не участвуют в уникальности и не мешают.
-- Имя idx_task_column_history_task_version — по конвенции прочих индексов
-- этой таблицы.
-- ----------------------------------------------------------------------------
DO $idx$
BEGIN
  IF to_regclass('public.task_column_history') IS NULL THEN
    RAISE NOTICE '182: public.task_column_history отсутствует — индекс не создаётся';
    RETURN;
  END IF;

  EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS idx_task_column_history_task_version
             ON public.task_column_history (task_id, task_version)
             WHERE task_version IS NOT NULL';
END
$idx$;

-- ----------------------------------------------------------------------------
-- Шаг 5. Контрольный блок: metadata удалён, инвариант зафиксирован, таблица
-- читается.
-- ----------------------------------------------------------------------------
DO $check$
DECLARE
  v_table regclass;
  v_exists boolean;
  v_index boolean;
  v_rows bigint;
BEGIN
  v_table := to_regclass('public.task_column_history');

  IF v_table IS NULL THEN
    RAISE NOTICE '182: public.task_column_history отсутствует — проверка не требуется';
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = v_table
      AND attname = 'metadata'
      AND attnum > 0
      AND NOT attisdropped
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION '182: task_column_history.metadata всё ещё существует после DROP';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'task_column_history'
      AND indexname = 'idx_task_column_history_task_version'
  ) INTO v_index;

  IF NOT v_index THEN
    RAISE EXCEPTION '182: индекс idx_task_column_history_task_version не создан';
  END IF;

  EXECUTE 'SELECT count(*) FROM public.task_column_history' INTO v_rows;

  RAISE NOTICE '182: OK — metadata удалён, инвариант зафиксирован, строк истории: %', v_rows;
END
$check$;

COMMIT;

-- PostgREST должен перечитать схему: в его кэше ещё есть удалённый столбец.
NOTIFY pgrst, 'reload schema';
