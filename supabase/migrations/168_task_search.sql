-- 168_task_search.sql
-- onitask · ONIT-105: поиск по задачам — лексический (3 канала) и смысловой (pgvector)
--
-- Зачем: поиска на «Столе» и Flow Board не было вовсе. Критерий задачи — найти
-- задачу по номеру («ONIT-41»), по UUID, по обрывку названия с опечаткой и по
-- словоформе («миграция» → «миграции»).
--
-- Правила:
--  · три лексических канала: точный номер/UUID, pg_trgm + ILIKE, FTS `russian`;
--  · фильтр по workspace обязателен и передаётся массивом (scope=all на «Столе»);
--  · подзадачи не ищутся (ADR-2026-09-30): у них нет векторов, выдача была бы
--    неконсистентной — лексика находила бы то, чего не находит смысл;
--  · смысловой канал не исключает «саму задачу» (в отличие от match_tasks,
--    который для этого и создан) — иначе поиск по задаче не находил бы её же.
--
-- pg_trgm и pgvector установлены в схему `extensions` (проверено), поэтому
-- search_path расширен явно — иначе 42883, как было с find_duplicate_tasks (123).

-- ---------------------------------------------------------------------------
-- 1. Индекс полнотекстового канала
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_tasks_fts
  ON public.tasks
  USING gin (to_tsvector('russian', coalesce(title, '') || ' ' || coalesce(description, '')));

COMMENT ON INDEX public.idx_tasks_fts IS
  'GIN по tsvector russian (title + description). Лексический канал ONIT-105: '
  'ILIKE не находит словоформы («миграция» ≠ «миграции»).';

-- ---------------------------------------------------------------------------
-- 2. Лексический поиск
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.search_tasks_lexical(
  p_workspace_ids uuid[],
  p_query         text,
  p_limit         integer DEFAULT 20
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
  v_query  text := btrim(COALESCE(p_query, ''));
  v_limit  integer := GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
  v_id     uuid;
  v_number integer;
  v_prefix text;
  v_like   text;
BEGIN
  IF v_query = '' THEN
    RAISE EXCEPTION 'empty_query' USING ERRCODE = '22023';
  END IF;

  IF p_workspace_ids IS NULL OR array_length(p_workspace_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  -- Точный канал: UUID, чистое число или "<префикс доски>-<число>".
  -- Префикс сверяется с префиксом ДОСКИ: «ALP-41» не должен молча находить
  -- задачу чужой доски.
  IF v_query ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_id := v_query::uuid;
  ELSIF v_query ~ '^[0-9]+$' THEN
    v_number := v_query::integer;
  ELSIF v_query ~* '^[A-Za-z0-9_]+-[0-9]+$' THEN
    v_prefix := split_part(v_query, '-', 1);
    v_number := split_part(v_query, '-', 2)::integer;
  END IF;

  v_like := '%' || replace(replace(v_query, '%', '\%'), '_', '\_') || '%';

  RETURN QUERY
  WITH candidates AS (
    SELECT
      t.id,
      t.workspace_id,
      t.title,
      t.task_number,
      t."column" AS column_name,
      t.priority,
      (v_id IS NOT NULL AND t.id = v_id) AS is_exact,
      (
        v_number IS NOT NULL
        AND t.task_number = v_number
        AND (v_prefix IS NULL OR lower(COALESCE(w.task_prefix, '')) = lower(v_prefix))
      ) AS is_number,
      (
        t.title ILIKE v_like ESCAPE '\'
        OR COALESCE(t.description, '') ILIKE v_like ESCAPE '\'
      ) AS is_like,
      extensions.similarity(t.title, v_query) AS sim,
      to_tsvector('russian', coalesce(t.title, '') || ' ' || coalesce(t.description, ''))
        @@ websearch_to_tsquery('russian', v_query) AS is_fts,
      ts_rank(
        to_tsvector('russian', coalesce(t.title, '') || ' ' || coalesce(t.description, '')),
        websearch_to_tsquery('russian', v_query)
      ) AS fts_rank
    FROM public.tasks t
    JOIN public.workspaces w ON w.id = t.workspace_id
    WHERE t.workspace_id = ANY (p_workspace_ids)
      AND t.parent_task_id IS NULL
  ),
  scored AS (
    SELECT
      c.*,
      CASE
        WHEN c.is_exact OR c.is_number THEN 'exact'
        WHEN c.is_like OR c.sim > 0.3 THEN 'trgm'
        WHEN c.is_fts THEN 'fts'
        ELSE NULL
      END AS channel,
      -- similarity() и ts_rank() отдают real, а колонка объявлена double precision:
      -- без приведения RETURN QUERY падает с 42804.
      (
        CASE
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
    CASE s.channel WHEN 'exact' THEN 0 WHEN 'trgm' THEN 1 ELSE 2 END,
    s.score DESC,
    s.id
  LIMIT v_limit;
END;
$$;

GRANT EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) TO service_role;

COMMENT ON FUNCTION public.search_tasks_lexical(uuid[], text, integer) IS
  'ONIT-105. Лексический поиск по корневым задачам: точный номер/UUID, '
  'pg_trgm + ILIKE, FTS russian. Фильтр по workspace обязателен.';

-- ---------------------------------------------------------------------------
-- 3. Смысловой поиск
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.search_tasks_semantic(
  query_embedding  vector(1024),
  p_workspace_ids  uuid[],
  p_match_count    integer DEFAULT 20,
  p_min_similarity double precision DEFAULT 0.75
)
RETURNS TABLE(
  id           uuid,
  workspace_id uuid,
  title        text,
  task_number  integer,
  column_name  text,
  priority     text,
  similarity   double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  SELECT
    t.id,
    t.workspace_id,
    t.title,
    t.task_number,
    t."column" AS column_name,
    t.priority,
    1 - (t.embedding <=> query_embedding) AS similarity
  FROM public.tasks t
  WHERE t.embedding IS NOT NULL
    AND t.parent_task_id IS NULL
    AND t.workspace_id = ANY (p_workspace_ids)
    AND 1 - (t.embedding <=> query_embedding) >= COALESCE(p_min_similarity, 0.75)
  ORDER BY similarity DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_match_count, 20), 100));
$$;

GRANT EXECUTE ON FUNCTION public.search_tasks_semantic(vector, uuid[], integer, double precision)
  TO service_role;

COMMENT ON FUNCTION public.search_tasks_semantic(vector, uuid[], integer, double precision) IS
  'ONIT-105. Косинусный поиск по tasks.embedding (e5-large, сторона запроса — '
  'префикс query:). В отличие от match_tasks не исключает задачу и не '
  'ограничен одним воркспейсом.';
