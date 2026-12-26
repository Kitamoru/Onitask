-- ============================================================================
-- 190_task_filters.sql
-- onitask · Фильтры задач в поиске + индексы под теги/дедлайны
--
-- search_tasks_lexical получает p_filters jsonb (дефолт '{}') и разрешает
-- пустой p_query, если передан хотя бы один активный фильтр:
--   assignee_ids uuid[], unassigned bool, columns text[], priorities text[],
--   tags text[] + tags_mode ('any'|'all'), deadline_state
--   ('overdue'|'today'|'week'|'none'), deadline_from/deadline_to timestamptz,
--   sprint_id uuid.
-- В режиме только фильтров channel='filter', сортировка по updated_at DESC.
-- Старая 3-аргументная сигнатура удаляется, чтобы PostgREST не выбирал
-- перегрузку неоднозначно.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Индексы под фильтры (IF NOT EXISTS по имени — безопасно на чистой базе)
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_tasks_tags_gin
  ON public.tasks USING gin (tags);

CREATE INDEX IF NOT EXISTS idx_tasks_filter_deadline
  ON public.tasks (workspace_id, deadline)
  WHERE parent_task_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_filter_sprint
  ON public.tasks (workspace_id, sprint_id)
  WHERE parent_task_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_filter_assignee
  ON public.tasks (workspace_id, assigned_to)
  WHERE parent_task_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_filter_column_priority
  ON public.tasks (workspace_id, "column", priority)
  WHERE parent_task_id IS NULL;

-- ---------------------------------------------------------------------------
-- 2. search_tasks_lexical + фильтры
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.search_tasks_lexical(uuid[], text, integer);

CREATE OR REPLACE FUNCTION public.search_tasks_lexical(
  p_workspace_ids uuid[],
  p_query         text,
  p_limit         integer DEFAULT 20,
  p_filters       jsonb   DEFAULT '{}'::jsonb
)
RETURNS TABLE(
  id           uuid,
  workspace_id uuid,
  title        text,
  task_number  integer,
  column_name  text,
  priority     text,
  channel      text,
  score        double precision
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_query          text := btrim(COALESCE(p_query, ''));
  v_limit          integer := GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
  v_filters        jsonb := COALESCE(p_filters, '{}'::jsonb);
  v_assignees      uuid[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_filters->'assignee_ids', '[]'::jsonb))::uuid);
  v_columns        text[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_filters->'columns', '[]'::jsonb)));
  v_priorities     text[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_filters->'priorities', '[]'::jsonb)));
  v_tags           text[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_filters->'tags', '[]'::jsonb)));
  v_tags_mode      text := COALESCE(NULLIF(v_filters->>'tags_mode', ''), 'any');
  v_deadline_state text := NULLIF(v_filters->>'deadline_state', '');
  v_deadline_from  timestamptz := NULLIF(v_filters->>'deadline_from', '')::timestamptz;
  v_deadline_to    timestamptz := NULLIF(v_filters->>'deadline_to', '')::timestamptz;
  v_sprint_id      uuid := NULLIF(v_filters->>'sprint_id', '')::uuid;
  v_unassigned     boolean := COALESCE((v_filters->>'unassigned')::boolean, false);
  v_has_query      boolean := v_query <> '';
  v_has_filters    boolean;
  v_id             uuid;
  v_number         integer;
  v_prefix         text;
  v_like           text;
BEGIN
  IF p_workspace_ids IS NULL OR array_length(p_workspace_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  v_has_filters :=
    v_unassigned
    OR cardinality(v_assignees) > 0
    OR cardinality(v_columns) > 0
    OR cardinality(v_priorities) > 0
    OR cardinality(v_tags) > 0
    OR v_deadline_state IS NOT NULL
    OR v_deadline_from IS NOT NULL
    OR v_deadline_to IS NOT NULL
    OR v_sprint_id IS NOT NULL;

  IF NOT v_has_query AND NOT v_has_filters THEN
    RAISE EXCEPTION 'empty_query' USING ERRCODE = '22023';
  END IF;

  IF v_has_query THEN
    IF v_query ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_id := v_query::uuid;
    ELSIF v_query ~ '^[0-9]+$' THEN
      v_number := v_query::integer;
    ELSIF v_query ~* '^[A-Za-z0-9_]+-[0-9]+$' THEN
      v_prefix := split_part(v_query, '-', 1);
      v_number := split_part(v_query, '-', 2)::integer;
    END IF;

    v_like := '%' || replace(replace(v_query, '%', '\%'), '_', '\_') || '%';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT
      t.id,
      t.workspace_id,
      t.title,
      t.task_number,
      t."column" AS column_name,
      t.priority,
      t.updated_at,
      (v_has_query AND v_id IS NOT NULL AND t.id = v_id) AS is_exact,
      (
        v_has_query
        AND v_number IS NOT NULL
        AND t.task_number = v_number
        AND (v_prefix IS NULL OR lower(COALESCE(w.task_prefix, '')) = lower(v_prefix))
      ) AS is_number,
      (
        v_has_query
        AND (
          t.title ILIKE v_like ESCAPE '\'
          OR COALESCE(t.description, '') ILIKE v_like ESCAPE '\'
        )
      ) AS is_like,
      CASE WHEN v_has_query THEN extensions.similarity(t.title, v_query) ELSE 0::real END AS sim,
      (
        v_has_query
        AND to_tsvector('russian', coalesce(t.title, '') || ' ' || coalesce(t.description, ''))
          @@ websearch_to_tsquery('russian', v_query)
      ) AS is_fts,
      CASE
        WHEN v_has_query THEN ts_rank(
          to_tsvector('russian', coalesce(t.title, '') || ' ' || coalesce(t.description, '')),
          websearch_to_tsquery('russian', v_query)
        )
        ELSE 0::real
      END AS fts_rank
    FROM public.tasks t
    JOIN public.workspaces w ON w.id = t.workspace_id
    WHERE t.workspace_id = ANY (p_workspace_ids)
      AND t.parent_task_id IS NULL
      AND (NOT v_unassigned OR t.assigned_to IS NULL)
      AND (v_unassigned OR cardinality(v_assignees) = 0 OR t.assigned_to = ANY (v_assignees))
      AND (cardinality(v_columns) = 0 OR t."column" = ANY (v_columns))
      AND (cardinality(v_priorities) = 0 OR t.priority = ANY (v_priorities))
      AND (
        cardinality(v_tags) = 0
        OR (
          CASE
            WHEN v_tags_mode = 'all' THEN t.tags @> v_tags
            ELSE t.tags && v_tags
          END
        )
      )
      AND (v_sprint_id IS NULL OR t.sprint_id = v_sprint_id)
      AND (
        v_deadline_state IS NULL
        OR (v_deadline_state = 'overdue' AND t.deadline IS NOT NULL AND t.deadline < now() AND t."column" <> 'done')
        OR (v_deadline_state = 'today' AND t.deadline >= date_trunc('day', now()) AND t.deadline < date_trunc('day', now()) + interval '1 day')
        OR (v_deadline_state = 'week' AND t.deadline >= now() AND t.deadline < now() + interval '7 days')
        OR (v_deadline_state = 'none' AND t.deadline IS NULL)
      )
      AND (v_deadline_from IS NULL OR t.deadline >= v_deadline_from)
      AND (v_deadline_to IS NULL OR t.deadline <= v_deadline_to)
  ),
  scored AS (
    SELECT
      c.*,
      CASE
        WHEN NOT v_has_query THEN 'filter'
        WHEN c.is_exact OR c.is_number THEN 'exact'
        WHEN c.is_like OR c.sim > 0.3 THEN 'trgm'
        WHEN c.is_fts THEN 'fts'
        ELSE NULL
      END AS channel,
      (
        CASE
          WHEN NOT v_has_query THEN 0
          WHEN c.is_exact OR c.is_number THEN 1
          WHEN c.is_like THEN GREATEST(c.sim, 0.5)
          WHEN c.sim > 0.3 THEN c.sim
          WHEN c.is_fts THEN c.fts_rank
          ELSE 0
        END
      )::double precision AS score
    FROM candidates c
  )
  SELECT s.id, s.workspace_id, s.title, s.task_number, s.column_name, s.priority, s.channel, s.score
  FROM scored s
  WHERE s.channel IS NOT NULL
  ORDER BY
    CASE s.channel WHEN 'exact' THEN 0 WHEN 'trgm' THEN 1 WHEN 'fts' THEN 2 ELSE 3 END,
    s.score DESC,
    s.updated_at DESC,
    s.id
  LIMIT v_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer, jsonb) TO service_role;
ALTER FUNCTION public.search_tasks_lexical(uuid[], text, integer, jsonb)
  SET search_path TO 'public', 'extensions', 'pg_temp';

COMMENT ON FUNCTION public.search_tasks_lexical(uuid[], text, integer, jsonb) IS
  'ONIT-105 + фильтры: лексический поиск (exact/trgm/fts) и выборка по фильтрам (assignee/column/priority/tags/deadline/sprint). Пустой query допустим при активных фильтрах (channel=filter).';
