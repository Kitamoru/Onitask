-- ============================================================================
-- 222_workspace_search.sql
-- onitask · Единый поиск search_workspace: поиск по комментариям задач.
--
--   pg_trgm-индексы: task_comments.body (только неудалённые) и
--   task_attachments.filename (для поиска по именам вложений через ILIKE);
--   RPC search_task_comments(p_workspace_id, p_query, p_limit) — SECURITY
--   DEFINER, service_role-only; ищет по body через ILIKE/trigram, отдаёт
--   snippet вокруг совпадения, full_id и имя автора. RLS не ослабляется.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_task_comments_body_trgm
  ON public.task_comments USING gin (body gin_trgm_ops)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_task_attachments_filename_trgm
  ON public.task_attachments USING gin (filename gin_trgm_ops);

CREATE OR REPLACE FUNCTION public.search_task_comments(
  p_workspace_id uuid,
  p_query text,
  p_limit integer DEFAULT 15
)
RETURNS TABLE (
  comment_id uuid,
  task_id uuid,
  task_title text,
  full_id text,
  snippet text,
  author_name text,
  created_at timestamptz,
  score double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  WITH params AS (
    SELECT
      NULLIF(btrim(COALESCE(p_query, '')), '') AS q,
      GREATEST(1, LEAST(COALESCE(p_limit, 15), 30)) AS lim
  ),
  escaped AS (
    SELECT
      q,
      lim,
      replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') AS pattern
    FROM params
    WHERE q IS NOT NULL
  )
  SELECT
    c.id AS comment_id,
    c.task_id,
    t.title AS task_title,
    CASE
      WHEN w.task_prefix IS NOT NULL AND t.task_number IS NOT NULL
      THEN w.task_prefix || '-' || t.task_number::text
      ELSE NULL
    END AS full_id,
    CASE
      WHEN position(lower(e.q) in lower(c.body)) > 0 THEN
        substr(c.body, GREATEST(1, position(lower(e.q) in lower(c.body)) - 80), 220)
      ELSE left(c.body, 220)
    END AS snippet,
    c.author_name,
    c.created_at,
    GREATEST(
      extensions.similarity(c.body, e.q),
      CASE WHEN c.body ILIKE '%' || e.pattern || '%' THEN 1.0 ELSE 0.0 END
    ) AS score
  FROM task_comments c
  JOIN tasks t ON t.id = c.task_id AND t.workspace_id = c.workspace_id
  JOIN workspaces w ON w.id = c.workspace_id
  JOIN escaped e ON TRUE
  WHERE c.workspace_id = p_workspace_id
    AND c.deleted_at IS NULL
    AND (c.body ILIKE '%' || e.pattern || '%' OR extensions.similarity(c.body, e.q) > 0.15)
  ORDER BY (c.body ILIKE '%' || e.pattern || '%') DESC, score DESC, c.created_at DESC
  LIMIT (SELECT lim FROM params);
$$;

REVOKE ALL ON FUNCTION public.search_task_comments(uuid, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_task_comments(uuid, text, integer) TO service_role;

COMMENT ON FUNCTION public.search_task_comments(uuid, text, integer) IS
  'Поиск по комментариям задачи в workspace (pg_trgm/ILIKE, snippet вокруг совпадения). Service-role only.';
