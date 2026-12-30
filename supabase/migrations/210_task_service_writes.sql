-- ============================================================================
-- 210_task_service_writes.sql
-- onitask · version-neutral сервисные записи в public.tasks
--
-- Зачем. trg_bump_task_version (046) безусловно поднимает tasks.version на
-- каждом UPDATE. Это нужно для INV-09 (оптимистичная блокировка пользовательских
-- мутаций), но ломает fencing-CAS hosted-runtime: ops_terminal сравнивает
-- tasks.version со снимком после ops_lease и возвращает version_conflict, если
-- фон успел записать cognitive_weight (enrich-task), embedding* (task-embed) или
-- производный is_blocked (cascade_unblock / reblock). ONIT-124 — реальный кейс:
-- обогащение подняло версию 2→3 во время прогона, результат агента отвергнут,
-- execution провисел до reaper (~20 мин), вложения прогона остались сиротами.
--
-- Решение. Триггер по-прежнему бампает версию по умолчанию (fail-safe), но
-- уважает transaction-local настройку onitask.skip_version_bump='1'. Её
-- выставляют только перечисленные ниже SECURITY DEFINER функции для сервисных
-- полей; пользовательские/ops-пути не затронуты.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.bump_task_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  -- INV-09 по умолчанию: любой UPDATE — +1 к версии.
  -- Явный служебный контекст сохраняет версию: это не пользовательское изменение.
  IF pg_catalog.current_setting('onitask.skip_version_bump', true) = '1' THEN
    RETURN NEW;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- Сервисная запись cognitive_weight от enrich-task (без bump версии).
-- expected_version — версия, которую видел enrich-task; при параллельной правке
-- человека (version уже уехала) UPDATE затронет 0 строк и значение не будет
-- перезаписано.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_task_enrichment(
  p_task_id uuid,
  p_expected_version integer,
  p_cognitive_weight integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_updated integer := 0;
  v_version integer;
  v_prev_skip text;
BEGIN
  IF p_cognitive_weight IS NULL OR p_cognitive_weight NOT BETWEEN 0 AND 3 THEN
    RETURN jsonb_build_object('applied', false, 'error', 'invalid_cognitive_weight');
  END IF;

  v_prev_skip := pg_catalog.current_setting('onitask.skip_version_bump', true);
  PERFORM pg_catalog.set_config('onitask.skip_version_bump', '1', true);

  UPDATE public.tasks
     SET cognitive_weight = p_cognitive_weight
   WHERE id = p_task_id
     AND version = p_expected_version;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  PERFORM pg_catalog.set_config('onitask.skip_version_bump', COALESCE(v_prev_skip, '0'), true);

  SELECT version INTO v_version FROM public.tasks WHERE id = p_task_id;
  RETURN jsonb_build_object('applied', v_updated = 1, 'version', v_version);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_task_enrichment(uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_task_enrichment(uuid, integer, integer)
  TO service_role;

COMMENT ON FUNCTION public.apply_task_enrichment(uuid, integer, integer) IS
  'Сервисная запись tasks.cognitive_weight без bump version (210). Только service_role; applied=false при смене версии.';

-- ----------------------------------------------------------------------------
-- Сервисная запись embedding* от task-embed (без bump версии).
-- expected_version защищает от записи устаревшего вектора, если title/description
-- успели изменить, пока считался эмбеддинг (тогда задача останется грязной и
-- пересчитается на следующем sweep).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_task_embedding(
  p_task_id uuid,
  p_expected_version integer,
  p_embedding double precision[],
  p_embedding_hash text,
  p_embedding_updated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_updated integer := 0;
  v_prev_skip text;
BEGIN
  IF p_embedding IS NULL OR COALESCE(array_length(p_embedding, 1), 0) <> 1024 THEN
    RETURN jsonb_build_object('applied', false, 'error', 'invalid_embedding');
  END IF;

  v_prev_skip := pg_catalog.current_setting('onitask.skip_version_bump', true);
  PERFORM pg_catalog.set_config('onitask.skip_version_bump', '1', true);

  UPDATE public.tasks
     SET embedding = p_embedding::vector(1024),
         embedding_hash = p_embedding_hash,
         embedding_updated_at = p_embedding_updated_at
   WHERE id = p_task_id
     AND version = p_expected_version;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  PERFORM pg_catalog.set_config('onitask.skip_version_bump', COALESCE(v_prev_skip, '0'), true);

  RETURN jsonb_build_object('applied', v_updated = 1);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_task_embedding(uuid, integer, double precision[], text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_task_embedding(uuid, integer, double precision[], text, timestamptz)
  TO service_role;

COMMENT ON FUNCTION public.apply_task_embedding(uuid, integer, double precision[], text, timestamptz) IS
  'Сервисная запись tasks.embedding/embedding_hash/embedding_updated_at без bump version (210). Только service_role.';

-- ----------------------------------------------------------------------------
-- Производный is_blocked: каскадная разблокировка при завершении блокера.
-- Версия зависимых задач не меняется (это не пользовательская правка).
-- Флаг сохраняется/восстанавливается, чтобы не влиять на последующие UPDATE
-- в той же транзакции (например, внутри ops_terminal).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cascade_unblock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_unblocked_ids uuid[];
  v_prev_skip text;
BEGIN
  IF NEW."column" = 'done' AND OLD."column" != 'done' THEN
    v_prev_skip := pg_catalog.current_setting('onitask.skip_version_bump', true);
    PERFORM pg_catalog.set_config('onitask.skip_version_bump', '1', true);

    WITH newly_unblocked AS (
      SELECT tr.to_task_id
      FROM public.task_relations tr
      WHERE tr.from_task_id  = NEW.id
        AND tr.relation_type = 'blocks'
        AND tr.workspace_id  = NEW.workspace_id
        AND NOT EXISTS (
          SELECT 1
          FROM public.task_relations tr2
          JOIN public.tasks t2 ON t2.id = tr2.from_task_id
          WHERE tr2.to_task_id    = tr.to_task_id
            AND tr2.relation_type = 'blocks'
            AND tr2.from_task_id != NEW.id
            AND t2."column"      != 'done'
        )
    ),
    updated AS (
      UPDATE public.tasks
      SET is_blocked = false
      WHERE id = ANY(SELECT to_task_id FROM newly_unblocked)
        AND is_blocked = true
      RETURNING id
    )
    SELECT array_agg(id) INTO v_unblocked_ids FROM updated;

    PERFORM pg_catalog.set_config(
      'onitask.skip_version_bump',
      COALESCE(v_prev_skip, '0'),
      true
    );

    IF v_unblocked_ids IS NOT NULL
       AND array_length(v_unblocked_ids, 1) > 0 THEN
      INSERT INTO public.enrichment_queue
        (workspace_id, type, payload, status, scheduled_at)
      VALUES (
        NEW.workspace_id,
        'bot_notify',
        jsonb_build_object(
          'workspace_id',       NEW.workspace_id,
          'alert_type',         'cascade_unblock',
          'completed_task_id',  NEW.id,
          'unblocked_task_ids', to_jsonb(v_unblocked_ids)
        ),
        'pending',
        NOW()
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- Производный is_blocked: переблокировка зависимых при переоткрытии задачи.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reblock_downstream_from_reopened_task()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_prev_skip text;
BEGIN
  v_prev_skip := pg_catalog.current_setting('onitask.skip_version_bump', true);
  PERFORM pg_catalog.set_config('onitask.skip_version_bump', '1', true);

  UPDATE public.tasks dependent
     SET is_blocked = true,
         updated_at = now()
    FROM public.task_relations tr
   WHERE tr.workspace_id = NEW.workspace_id
     AND tr.from_task_id = NEW.id
     AND tr.to_task_id = dependent.id
     AND tr.relation_type = 'blocks'
     AND dependent.workspace_id = NEW.workspace_id
     AND dependent."column" <> 'done'
     AND dependent.is_blocked = false;

  PERFORM pg_catalog.set_config(
    'onitask.skip_version_bump',
    COALESCE(v_prev_skip, '0'),
    true
  );

  RETURN NEW;
END;
$$;
