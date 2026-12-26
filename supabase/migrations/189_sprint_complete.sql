-- ============================================================================
-- 189_sprint_complete.sql
-- onitask · US-06: завершение спринта с распределением незакрытых задач
--
-- Атомарная операция complete_sprint:
--   · блокирует спринт (FOR UPDATE), проверяет статус planning/active;
--   · при необходимости создаёт «следующий спринт» (planning);
--   · требует решение по КАЖДОЙ незакрытой задаче (column <> 'done');
--       next_sprint — перенести sprint_id в целевой спринт воркспейса;
--       backlog     — sprint_id = NULL и column = 'backlog' (история хода
--                     запишется триггером record_task_column_move);
--       delete      — удалить задачу (каскады 035);
--   · переводит спринт в status = 'completed' (триггер инвалидации контекста
--     trg_context_invalidate_sprints срабатывает на UPDATE OF status).
-- Ошибка на любом шаге откатывает всю транзакцию (включая создание нового
-- спринта и уже применённые переносы).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.complete_sprint(
  p_sprint_id   uuid,
  p_resolutions jsonb DEFAULT '[]'::jsonb,
  p_new_sprint  jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sprint          record;
  v_new_sprint_id   uuid;
  v_res_total       integer;
  v_res_distinct    integer;
  v_missing         integer;
  v_extra           integer;
  v_row_count       integer;
  v_moved           integer := 0;
  v_backlogged      integer := 0;
  v_deleted         integer := 0;
  v_res             record;
  v_target_id       uuid;
  v_uuid_re         constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  SELECT id, workspace_id, status
    INTO v_sprint
  FROM public.sprints
  WHERE id = p_sprint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sprint_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_sprint.status NOT IN ('planning', 'active') THEN
    RAISE EXCEPTION 'invalid_status:%', v_sprint.status USING ERRCODE = 'P0001';
  END IF;

  IF p_resolutions IS NULL OR jsonb_typeof(p_resolutions) <> 'array' THEN
    RAISE EXCEPTION 'invalid_resolutions' USING ERRCODE = '22023';
  END IF;

  -- Синтаксис элементов до любых uuid-кастов.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_resolutions) r
    WHERE jsonb_typeof(r) <> 'object'
      OR COALESCE(r->>'task_id', '') !~* v_uuid_re
      OR COALESCE(r->>'action', '') NOT IN ('next_sprint', 'backlog', 'delete')
      OR (
        NULLIF(r->>'target_sprint_id', '') IS NOT NULL
        AND COALESCE(r->>'target_sprint_id', '') !~* v_uuid_re
      )
  ) THEN
    RAISE EXCEPTION 'invalid_resolutions' USING ERRCODE = '22023';
  END IF;

  SELECT count(*), count(DISTINCT lower(r->>'task_id'))
    INTO v_res_total, v_res_distinct
  FROM jsonb_array_elements(p_resolutions) r;
  IF v_res_total <> v_res_distinct THEN
    RAISE EXCEPTION 'invalid_resolutions:duplicate_task' USING ERRCODE = '22023';
  END IF;

  -- Новый следующий спринт: создаётся только если на него есть ссылка
  -- (next_sprint без target_sprint_id).
  IF p_new_sprint IS NOT NULL AND jsonb_typeof(p_new_sprint) <> 'null' THEN
    IF jsonb_typeof(p_new_sprint) <> 'object'
       OR COALESCE(btrim(p_new_sprint->>'name'), '') = ''
       OR COALESCE(p_new_sprint->>'start_date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR COALESCE(p_new_sprint->>'end_date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    THEN
      RAISE EXCEPTION 'invalid_new_sprint' USING ERRCODE = '22023';
    END IF;

    IF (p_new_sprint->>'start_date')::date > (p_new_sprint->>'end_date')::date THEN
      RAISE EXCEPTION 'invalid_new_sprint:dates_order' USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_resolutions) r
      WHERE r->>'action' = 'next_sprint'
        AND NULLIF(r->>'target_sprint_id', '') IS NULL
    ) THEN
      RAISE EXCEPTION 'invalid_new_sprint:unused' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.sprints (workspace_id, name, start_date, end_date, goal, status)
    VALUES (
      v_sprint.workspace_id,
      btrim(p_new_sprint->>'name'),
      (p_new_sprint->>'start_date')::date,
      (p_new_sprint->>'end_date')::date,
      NULLIF(btrim(COALESCE(p_new_sprint->>'goal', '')), ''),
      'planning'
    )
    RETURNING id INTO v_new_sprint_id;
  ELSE
    v_new_sprint_id := NULL;
  END IF;

  -- Покрытие: все незакрытые задачи спринта должны иметь ровно одно решение,
  -- и ни одно решение не должно ссылаться на чужие/закрытые задачи.
  SELECT count(*)
    INTO v_missing
  FROM public.tasks t
  WHERE t.sprint_id = p_sprint_id
    AND t.workspace_id = v_sprint.workspace_id
    AND t."column" <> 'done'
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_resolutions) r
      WHERE lower(r->>'task_id') = t.id::text
    );
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'resolutions_mismatch:missing' USING ERRCODE = '22023';
  END IF;

  SELECT count(*)
    INTO v_extra
  FROM jsonb_array_elements(p_resolutions) r
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.tasks t
    WHERE t.id = (r->>'task_id')::uuid
      AND t.sprint_id = p_sprint_id
      AND t.workspace_id = v_sprint.workspace_id
      AND t."column" <> 'done'
  );
  IF v_extra > 0 THEN
    RAISE EXCEPTION 'resolutions_mismatch:extra' USING ERRCODE = '22023';
  END IF;

  -- Применяем решения.
  FOR v_res IN
    SELECT
      (r->>'task_id')::uuid AS task_id,
      r->>'action' AS action,
      NULLIF(r->>'target_sprint_id', '') AS target_sprint_id
    FROM jsonb_array_elements(p_resolutions) r
  LOOP
    IF v_res.action = 'next_sprint' THEN
      v_target_id := NULLIF(v_res.target_sprint_id, '')::uuid;
      IF v_target_id IS NULL THEN
        v_target_id := v_new_sprint_id;
      END IF;

      IF v_target_id IS NULL OR v_target_id = p_sprint_id THEN
        RAISE EXCEPTION 'target_sprint_invalid' USING ERRCODE = '22023';
      END IF;

      PERFORM 1
      FROM public.sprints ts
      WHERE ts.id = v_target_id
        AND ts.workspace_id = v_sprint.workspace_id
        AND ts.status IN ('planning', 'active');
      IF NOT FOUND THEN
        RAISE EXCEPTION 'target_sprint_invalid' USING ERRCODE = '22023';
      END IF;

      UPDATE public.tasks
      SET sprint_id = v_target_id,
          updated_at = now()
      WHERE id = v_res.task_id
        AND sprint_id = p_sprint_id
        AND workspace_id = v_sprint.workspace_id;
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_moved := v_moved + v_row_count;

    ELSIF v_res.action = 'backlog' THEN
      UPDATE public.tasks
      SET sprint_id = NULL,
          "column" = 'backlog',
          updated_at = now()
      WHERE id = v_res.task_id
        AND sprint_id = p_sprint_id
        AND workspace_id = v_sprint.workspace_id;
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_backlogged := v_backlogged + v_row_count;

    ELSIF v_res.action = 'delete' THEN
      DELETE FROM public.tasks
      WHERE id = v_res.task_id
        AND sprint_id = p_sprint_id
        AND workspace_id = v_sprint.workspace_id;
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted := v_deleted + v_row_count;
    END IF;
  END LOOP;

  UPDATE public.sprints
  SET status = 'completed'
  WHERE id = p_sprint_id;

  RETURN jsonb_build_object(
    'sprint_id', p_sprint_id,
    'next_sprint_id', v_new_sprint_id,
    'moved', v_moved,
    'backlogged', v_backlogged,
    'deleted', v_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_sprint(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_sprint(uuid, jsonb, jsonb) TO service_role;

COMMENT ON FUNCTION public.complete_sprint(uuid, jsonb, jsonb) IS
  'US-06: атомарно завершает спринт (status=completed), распределяя незакрытые задачи по решениям next_sprint/backlog/delete; опционально создаёт следующий спринт.';
