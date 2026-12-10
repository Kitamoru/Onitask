-- 162_agent_find_tasks_uuid_column.sql
-- ONIT-101: поиск по UUID и фильтр по колонке.
--
-- Зачем: критерий задачи — найти задачу за один вызов по ONIT-92, по UUID и по
-- фрагменту названия. Поиск по UUID не работал: запрос уходил в ILIKE по
-- названию и давал пустой результат. Фильтр column? позволяет искать «в работе»
-- не выбирая всё подряд.
--
-- Сортировка остаётся (created_at, id), а не updated_at DESC из исходного
-- критерия: keyset по изменяемому ключу нестабилен — задача, обновлённая между
-- страницами, перескакивает и даёт дубли или пропуски. (created_at, id)
-- неизменяем, поэтому страницы не пересекаются.
--
-- Сигнатура меняется (добавлен p_column), поэтому старую функцию снимаем явно.

DROP FUNCTION IF EXISTS public.agent_find_tasks(uuid, text, boolean, integer, jsonb);

CREATE FUNCTION public.agent_find_tasks(
  p_workspace_id uuid,
  p_query text,
  p_include_subtasks boolean DEFAULT false,
  p_limit integer DEFAULT 20,
  p_cursor jsonb DEFAULT NULL,
  p_column text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 20), 200));
  v_query text := btrim(COALESCE(p_query, ''));
  v_prefix text;
  v_number integer;
  v_id uuid;
  v_cursor_created_at timestamptz;
  v_cursor_id uuid;
  v_total integer;
  v_after_cursor integer;
  v_tasks jsonb;
  v_next jsonb;
BEGIN
  IF v_query = '' THEN
    RAISE EXCEPTION 'empty_query' USING ERRCODE = '22023';
  END IF;

  IF p_column IS NOT NULL AND p_column NOT IN ('backlog', 'in_progress', 'review', 'done') THEN
    RAISE EXCEPTION 'invalid_column' USING ERRCODE = '22023';
  END IF;

  IF p_cursor IS NOT NULL THEN
    v_cursor_created_at := (p_cursor->>'created_at')::timestamptz;
    v_cursor_id := (p_cursor->>'id')::uuid;
    IF v_cursor_created_at IS NULL OR v_cursor_id IS NULL THEN
      RAISE EXCEPTION 'invalid_cursor' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT COALESCE(w.task_prefix, 'TASK')
    INTO v_prefix
    FROM public.workspaces w
   WHERE w.id = p_workspace_id;

  -- UUID → точное совпадение по id; "<префикс>-<число>" или число → task_number;
  -- иначе — нечёткий поиск по названию.
  IF v_query ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_id := v_query::uuid;
  ELSIF v_query ~ '^[0-9]+$' THEN
    v_number := v_query::integer;
  ELSIF v_query ~* '^[A-Za-z0-9_]+-[0-9]+$' THEN
    IF lower(split_part(v_query, '-', 1)) <> lower(COALESCE(v_prefix, '')) THEN
      RAISE EXCEPTION 'invalid_prefix' USING ERRCODE = '22023';
    END IF;
    v_number := split_part(v_query, '-', 2)::integer;
  END IF;

  WITH base AS (
    SELECT
      t.id,
      t.title,
      t."column" AS column_name,
      t.assigned_to,
      t.reviewer_id,
      t.version,
      t.is_inbox,
      t.is_blocked,
      t.task_number,
      t.parent_task_id,
      t.created_at
    FROM public.tasks t
    WHERE t.workspace_id = p_workspace_id
      AND (COALESCE(p_include_subtasks, false) OR t.parent_task_id IS NULL)
      AND (p_column IS NULL OR t."column" = p_column)
      AND (
        CASE
          WHEN v_id IS NOT NULL THEN t.id = v_id
          WHEN v_number IS NOT NULL THEN t.task_number = v_number
          ELSE t.title ILIKE '%' || replace(replace(v_query, '%', '\%'), '_', '\_') || '%' ESCAPE '\'
        END
      )
  ),
  page AS (
    SELECT
      b.*,
      row_number() OVER (ORDER BY b.created_at ASC, b.id ASC) AS rn
    FROM base b
    WHERE p_cursor IS NULL
       OR (b.created_at, b.id) > (v_cursor_created_at, v_cursor_id)
  )
  SELECT
    (SELECT count(*)::int FROM base),
    (SELECT count(*)::int FROM page),
    (
      SELECT jsonb_agg(
               jsonb_build_object(
                 'id', p.id,
                 'title', p.title,
                 'column', p.column_name,
                 'assigned_to', p.assigned_to,
                 'reviewer_id', p.reviewer_id,
                 'version', p.version,
                 'is_inbox', p.is_inbox,
                 'is_blocked', p.is_blocked,
                 'task_number', COALESCE(p.task_number, 0),
                 'full_id', COALESCE(v_prefix, 'TASK') || '-' || COALESCE(p.task_number, 0),
                 'parent_task_id', p.parent_task_id,
                 'created_at', p.created_at
               )
               ORDER BY p.rn
             )
        FROM page p
       WHERE p.rn <= v_limit
    ),
    (
      SELECT jsonb_build_object('created_at', p.created_at, 'id', p.id)
        FROM page p
       WHERE p.rn = v_limit
    )
  INTO v_total, v_after_cursor, v_tasks, v_next;

  RETURN jsonb_build_object(
    'total', COALESCE(v_total, 0),
    'truncated', COALESCE(v_after_cursor, 0) > v_limit,
    'next_cursor', CASE WHEN COALESCE(v_after_cursor, 0) > v_limit THEN v_next ELSE NULL END,
    'tasks', COALESCE(v_tasks, '[]'::jsonb)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb, text)
  TO service_role;
