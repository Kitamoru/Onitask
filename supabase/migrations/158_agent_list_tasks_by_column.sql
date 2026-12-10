-- 158_agent_list_tasks_by_column.sql
-- Честный листинг задач по колонке для агентской поверхности (MCP §4.1).
--
-- Что было не так (2026-12-10, разбор пробелов MCP):
--  · листинг молча обрезался (limit ≤ 50) без total/truncated/курсора: агент
--    видел 20 задач из 172 и не знал об этом;
--  · сортировка по blocking_value применялась ПОСЛЕ пагинации — «первая
--    неблокирующая задача с максимальным blocking value» выбиралась из первых
--    20 строк, а не из всей колонки;
--  · порядок был только по created_at: при равном created_at страницы
--    перемешивались между запросами (нет стабильного ключа);
--  · blocking_value считался N+1 запросами (по одному count на задачу).
--
-- Что здесь: одна функция, один проход. Ключ сортировки всегда заканчивается на
-- (created_at, id) — он и есть курсор. total — размер всей колонки (не страницы),
-- truncated — «есть ли строки после этой страницы», next_cursor — ключ последней
-- выданной строки, если truncated.

CREATE INDEX IF NOT EXISTS idx_tasks_agent_listing
  ON public.tasks (workspace_id, "column", created_at, id)
  WHERE parent_task_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_task_relations_blocks_from
  ON public.task_relations (workspace_id, from_task_id)
  WHERE relation_type = 'blocks';

CREATE OR REPLACE FUNCTION public.agent_list_tasks_by_column(
  p_workspace_id uuid,
  p_column text,
  p_agent_worker_id uuid DEFAULT NULL,
  p_sort_by_blocking_value boolean DEFAULT false,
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
  -- Smart Backlog имеет смысл только в backlog (контракт §4.1).
  v_sort boolean := COALESCE(p_sort_by_blocking_value, false) AND p_column = 'backlog';
  v_cursor_bv bigint;
  v_cursor_created_at timestamptz;
  v_cursor_id uuid;
  v_prefix text;
  v_total integer;
  v_after_cursor integer;
  v_tasks jsonb;
  v_next jsonb;
BEGIN
  IF p_column NOT IN ('backlog', 'in_progress', 'review', 'done') THEN
    RAISE EXCEPTION 'invalid_column' USING ERRCODE = '22023';
  END IF;

  IF p_cursor IS NOT NULL THEN
    v_cursor_bv := (p_cursor->>'blocking_value')::bigint;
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
      t.created_at,
      CASE WHEN v_sort THEN (
        SELECT count(*)
          FROM public.task_relations r
         WHERE r.workspace_id = t.workspace_id
           AND r.from_task_id = t.id
           AND r.relation_type = 'blocks'
      ) ELSE NULL END AS blocking_value
    FROM public.tasks t
    WHERE t.workspace_id = p_workspace_id
      AND t."column" = p_column
      -- SUB-01: подзадачи — не самостоятельная работа агента.
      AND t.parent_task_id IS NULL
      AND (p_agent_worker_id IS NULL OR t.assigned_to = p_agent_worker_id)
  ),
  page AS (
    SELECT
      b.*,
      row_number() OVER (
        ORDER BY
          CASE WHEN v_sort THEN COALESCE(b.blocking_value, 0) END DESC,
          b.created_at ASC,
          b.id ASC
      ) AS rn
    FROM base b
    WHERE p_cursor IS NULL
       OR (
         CASE WHEN v_sort THEN
           COALESCE(b.blocking_value, 0) < COALESCE(v_cursor_bv, 0)
           OR (
             COALESCE(b.blocking_value, 0) = COALESCE(v_cursor_bv, 0)
             AND (b.created_at, b.id) > (v_cursor_created_at, v_cursor_id)
           )
         ELSE
           (b.created_at, b.id) > (v_cursor_created_at, v_cursor_id)
         END
       )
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
                 'blocking_value', p.blocking_value,
                 'created_at', p.created_at
               )
               ORDER BY p.rn
             )
        FROM page p
       WHERE p.rn <= v_limit
    ),
    (
      SELECT jsonb_build_object(
               'created_at', p.created_at,
               'id', p.id,
               'blocking_value', p.blocking_value
             )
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

GRANT EXECUTE ON FUNCTION public.agent_list_tasks_by_column(uuid, text, uuid, boolean, integer, jsonb)
  TO service_role;
