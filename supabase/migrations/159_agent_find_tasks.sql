-- 159_agent_find_tasks.sql
-- Поиск задач для агентской поверхности (read-only, квота не списывается).
--
-- Зачем: у агента был только листинг по колонке. Найти задачу по номеру
-- («ONIT-42») или по названию было нечем — приходилось листать страницы.
--
-- Правила:
--  · изоляция по доске — p_workspace_id обязателен, чужие задачи не видны;
--  · запрос вида "<префикс>-<число>" сверяется с префиксом ДОСКИ: чужой префикс
--    отклоняется (invalid_prefix), а не молча даёт пустой результат;
--  · чистое число — это task_number; иначе — нечёткий поиск по названию
--    (ILIKE, индекс pg_trgm);
--  · подзадачи по умолчанию скрыты: у всех 135 текущих подзадач task_number
--    NULL, поэтому поиск по номеру их не находит вовсе — нужен явный
--    include_subtasks;
--  · ответ того же вида, что у листинга: total / truncated / next_cursor,
--    keyset-курсор по (created_at, id).

CREATE INDEX IF NOT EXISTS idx_tasks_title_trgm
  ON public.tasks USING gin (title gin_trgm_ops);

CREATE OR REPLACE FUNCTION public.agent_find_tasks(
  p_workspace_id uuid,
  p_query text,
  p_include_subtasks boolean DEFAULT false,
  p_limit integer DEFAULT 20,
  p_cursor jsonb DEFAULT NULL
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

  -- "<префикс>-<число>" или просто число.
  IF v_query ~ '^[0-9]+$' THEN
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
      AND (
        CASE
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

GRANT EXECUTE ON FUNCTION public.agent_find_tasks(uuid, text, boolean, integer, jsonb)
  TO service_role;
