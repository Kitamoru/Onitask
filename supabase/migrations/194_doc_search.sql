-- ============================================================================
-- 194_doc_search.sql
-- onitask · Гибридный поиск по документам (FTS + trigram + pgvector) и
-- источники AI-подсказки.
-- ============================================================================

ALTER TABLE public.task_enrichments
  ADD COLUMN IF NOT EXISTS hint_sources jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_doc_chunks_content_fts
  ON public.workspace_doc_chunks
  USING GIN (to_tsvector('russian', content));

CREATE INDEX IF NOT EXISTS idx_doc_chunks_content_trgm
  ON public.workspace_doc_chunks
  USING GIN (content gin_trgm_ops);

CREATE OR REPLACE FUNCTION public.search_doc_chunks(
  p_workspace_id    uuid,
  p_query           text,
  p_match_count     int DEFAULT 8,
  p_query_embedding vector(1024) DEFAULT NULL,
  p_min_similarity  float DEFAULT 0.68,
  p_document_id     uuid DEFAULT NULL
)
RETURNS TABLE(
  chunk_id    uuid,
  document_id uuid,
  filename    text,
  doc_title   text,
  section     text,
  content     text,
  score       double precision,
  similarity  double precision,
  channels    text[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_query text := btrim(coalesce(p_query, ''));
  v_limit int := greatest(1, least(coalesce(p_match_count, 8), 50));
  v_like  text;
  v_tsq   tsquery;
BEGIN
  IF p_workspace_id IS NULL THEN
    RETURN;
  END IF;

  IF v_query <> '' THEN
    v_like := '%' || replace(
      replace(
        replace(v_query, chr(92), chr(92) || chr(92)),
        '%', chr(92) || '%'
      ),
      '_', chr(92) || '_'
    ) || '%';
    v_tsq := websearch_to_tsquery('russian', v_query);
  END IF;

  RETURN QUERY
  WITH scoped AS (
    SELECT
      c.id AS chunk_id,
      c.document_id,
      c.content,
      c.meta_headers,
      c.embedding,
      d.filename,
      coalesce(nullif(d.title, ''), d.filename) AS doc_title
    FROM public.workspace_doc_chunks c
    JOIN public.workspace_documents d ON d.id = c.document_id
    WHERE c.workspace_id = p_workspace_id
      AND d.workspace_id = p_workspace_id
      AND d.status = 'ready'
      AND (p_document_id IS NULL OR c.document_id = p_document_id)
  ),
  sem AS (
    SELECT
      s.chunk_id,
      row_number() OVER (ORDER BY s.embedding <=> p_query_embedding) AS rn,
      (1 - (s.embedding <=> p_query_embedding))::double precision AS similarity
    FROM scoped s
    WHERE p_query_embedding IS NOT NULL
      AND s.embedding IS NOT NULL
      AND (1 - (s.embedding <=> p_query_embedding)) >= coalesce(p_min_similarity, 0)
    ORDER BY s.embedding <=> p_query_embedding
    LIMIT v_limit * 3
  ),
  fts AS (
    SELECT
      s.chunk_id,
      row_number() OVER (
        ORDER BY ts_rank_cd(to_tsvector('russian', s.content), v_tsq) DESC
      ) AS rn,
      NULL::double precision AS similarity
    FROM scoped s
    WHERE v_tsq IS NOT NULL
      AND to_tsvector('russian', s.content) @@ v_tsq
    ORDER BY ts_rank_cd(to_tsvector('russian', s.content), v_tsq) DESC
    LIMIT v_limit * 3
  ),
  trgm AS (
    SELECT
      s.chunk_id,
      row_number() OVER (
        ORDER BY greatest(
          extensions.similarity(lower(s.content), lower(v_query)),
          extensions.word_similarity(lower(v_query), lower(s.content))
        ) DESC
      ) AS rn,
      NULL::double precision AS similarity
    FROM scoped s
    WHERE v_query <> ''
      AND (
        (v_like IS NOT NULL AND s.content ILIKE v_like)
        OR extensions.word_similarity(lower(v_query), lower(s.content)) >= 0.35
      )
    ORDER BY greatest(
      extensions.similarity(lower(s.content), lower(v_query)),
      extensions.word_similarity(lower(v_query), lower(s.content))
    ) DESC
    LIMIT v_limit * 3
  ),
  hits AS (
    SELECT chunk_id, 'semantic'::text AS channel, rn, similarity FROM sem
    UNION ALL
    SELECT chunk_id, 'fts'::text AS channel, rn, NULL::double precision FROM fts
    UNION ALL
    SELECT chunk_id, 'trgm'::text AS channel, rn, NULL::double precision FROM trgm
  ),
  fused AS (
    SELECT
      chunk_id,
      sum(1.0 / (60.0 + rn))::double precision AS score,
      max(similarity)::double precision AS similarity,
      array_agg(DISTINCT channel ORDER BY channel) AS channels
    FROM hits
    GROUP BY chunk_id
  )
  SELECT
    s.chunk_id,
    s.document_id,
    s.filename,
    s.doc_title,
    coalesce(
      nullif(s.meta_headers->>'section', ''),
      nullif(s.meta_headers->>'heading_path', ''),
      nullif(s.meta_headers->>'h2', ''),
      nullif(s.meta_headers->>'h1', ''),
      ''
    ) AS section,
    s.content,
    f.score,
    coalesce(f.similarity, 0)::double precision AS similarity,
    f.channels
  FROM fused f
  JOIN scoped s ON s.chunk_id = f.chunk_id
  ORDER BY f.score DESC, s.document_id, s.chunk_id
  LIMIT v_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.search_doc_chunks(uuid, text, integer, vector, double precision, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_doc_chunks(uuid, text, integer, vector, double precision, uuid)
  TO service_role;

COMMENT ON FUNCTION public.search_doc_chunks(uuid, text, integer, vector, double precision, uuid) IS
  'Гибридный поиск по чанкам документов: pgvector (если передан embedding) + FTS (russian) + trigram/fuzzy, слияние RRF. Только ready-документы workspace.';

-- get_workspace_core (миграция 174) возвращает задачи и enrichments; добавляем
-- ai_hint и hint_sources, чтобы бандл-путь my-data доставлял их в UI без
-- дополнительного запроса к таблице.
CREATE OR REPLACE FUNCTION public.get_workspace_core(
  p_telegram_id bigint,
  p_workspace_ids uuid[] DEFAULT NULL,
  p_metrics_workspace_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
PARALLEL SAFE
SET search_path = ''
SET statement_timeout = '1500ms'
SET lock_timeout = '1s'
AS $fn$
WITH
budget AS (
  SELECT (4 * 1024 * 1024)::bigint AS max_bytes
),
caller AS (
  -- Профиль по проверенному telegram_id: index scan, без сетевого круга.
  SELECT p.id AS profile_id
  FROM public.profiles p
  WHERE p.telegram_id = p_telegram_id
),
membership_workers AS (
  -- Активное участие вызывающего: единственный барьер изоляции (service_role
  -- обходит RLS, поэтому membership внутри функции — обязателен).
  SELECT w.*
  FROM public.workers w
  WHERE w.source_id = (SELECT profile_id::text FROM caller)
    AND w.is_active = true
),
membership AS (
  SELECT DISTINCT mw.workspace_id AS id
  FROM membership_workers mw
  WHERE mw.workspace_id IS NOT NULL
),
scope AS (
  -- NULL = «все мои доски», заданный список пересекается с membership.
  SELECT DISTINCT s.id
  FROM (
    SELECT m.id FROM membership m WHERE p_workspace_ids IS NULL
    UNION ALL
    SELECT unnest(p_workspace_ids)
  ) s
  WHERE s.id IN (SELECT id FROM membership)
),
metrics_ws AS (
  -- Доска метрик: запрошенная, если она моя, иначе первая доска membership.
  SELECT (
    SELECT CASE
      WHEN p_metrics_workspace_id IN (SELECT id FROM membership)
        THEN p_metrics_workspace_id
      ELSE (
        SELECT mw.workspace_id
        FROM membership_workers mw
        WHERE mw.workspace_id IS NOT NULL
        LIMIT 1
      )
    END
  ) AS id
),
waiting AS (
  SELECT DISTINCT w.task_id
  FROM public.waiting_agent_tasks w
  WHERE w.workspace_id IN (SELECT id FROM scope)
),
task_rows AS (
  SELECT
    t.id,
    t.workspace_id,
    t.task_number,
    jsonb_build_object(
      'id', t.id,
      'workspace_id', t.workspace_id,
      'task_number', t.task_number,
      'title', t.title,
      'description', t.description,
      'tags', t.tags,
      'column', t."column",
      'priority', t.priority,
      'deadline', t.deadline,
      'deadline_urgency', t.deadline_urgency,
      'is_inbox', t.is_inbox,
      'is_blocked', t.is_blocked,
      'needs_human', t.needs_human,
      'escalation_reason', t.escalation_reason,
      'assigned_to', t.assigned_to,
      'reviewer_id', t.reviewer_id,
      'handoff_to', t.handoff_to,
      'handoff_notes', t.handoff_notes,
      'sprint_id', t.sprint_id,
      'cognitive_weight', t.cognitive_weight,
      'raw_input', t.raw_input,
      'clarity_score', t.clarity_score,
      'complexity', t.complexity,
      'enrichment_strategy', t.enrichment_strategy,
      'version', t.version,
      'moved_to_column_at', t.moved_to_column_at,
      'position', t.position,
      'source', t.source,
      'metadata', t.metadata,
      'created_at', t.created_at,
      'updated_at', t.updated_at,
      'created_by', t.created_by,
      'parent_task_id', t.parent_task_id,
      'subtask_index', t.subtask_index,
      -- Производные поля: раньше роут добирал их отдельными запросами.
      'story_points', e.story_points,
      'ai_hint', e.ai_hint,
      'hint_sources', e.hint_sources,
      'waits_for_agent', (wa.task_id IS NOT NULL),
      'parent_task_number', pt.task_number,
      'workspace_prefix', COALESCE(wsp.task_prefix, 'TASK'),
      'workspace_name', COALESCE(wsp.name, wsp.task_prefix, 'TASK'),
      'created_by_name', cb.display_name,
      'assigned_to_name', ab.display_name
    ) AS j
  FROM public.tasks t
  LEFT JOIN public.task_enrichments e ON e.task_id = t.id
  LEFT JOIN public.workspaces wsp ON wsp.id = t.workspace_id
  LEFT JOIN public.tasks pt ON pt.id = t.parent_task_id
  LEFT JOIN public.workers cb ON cb.id = t.created_by
  LEFT JOIN public.workers ab ON ab.id = t.assigned_to
  LEFT JOIN waiting wa ON wa.task_id = t.id
  WHERE t.workspace_id IN (SELECT id FROM scope)
),
task_sized AS (
  SELECT tr.id, tr.workspace_id, tr.task_number, tr.j,
         pg_column_size(tr.j::text) AS bytes
  FROM task_rows tr
),
task_cum AS (
  SELECT ts.*,
         SUM(ts.bytes) OVER (
           ORDER BY ts.workspace_id, ts.task_number NULLS LAST, ts.id
         ) AS cum_bytes
  FROM task_sized ts
),
task_kept AS (
  SELECT tc.id, tc.j
  FROM task_cum tc
  WHERE tc.cum_bytes <= (SELECT max_bytes FROM budget)
),
enrichment_rows AS (
  SELECT e.task_id, e.story_points, e.ai_hint, e.hint_sources
  FROM public.task_enrichments e
  WHERE e.workspace_id IN (SELECT id FROM scope)
),
rework_rows AS (
  SELECT h.task_id, h.from_column, h.to_column, h.moved_at
  FROM public.task_column_history h
  JOIN public.tasks t ON t.id = h.task_id
  WHERE t.workspace_id IN (SELECT id FROM scope)
    AND h.from_column = 'review'
    AND h.to_column = 'in_progress'
),
human_source_ids AS (
  SELECT DISTINCT (w.source_id)::uuid AS profile_id
  FROM public.workers w
  WHERE w.workspace_id IN (SELECT id FROM membership)
    AND w.is_active = true
    AND w.type = 'human'
    AND w.source_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
),
status_rows AS (
  SELECT p.id, p.status
  FROM public.profiles p
  WHERE p.id IN (SELECT profile_id FROM human_source_ids)
)
SELECT jsonb_build_object(
  'profile_id', (SELECT profile_id FROM caller),
  'workspace_ids', COALESCE((SELECT jsonb_agg(s.id) FROM scope s), '[]'::jsonb),
  'membership_workspace_ids', COALESCE((SELECT jsonb_agg(m.id) FROM membership m), '[]'::jsonb),
  'metrics_workspace_id', (SELECT id FROM metrics_ws),
  'user_workers', COALESCE(
    (SELECT jsonb_agg(to_jsonb(mw)) FROM membership_workers mw), '[]'::jsonb),
  'workers', COALESCE(
    (SELECT jsonb_agg(to_jsonb(w))
     FROM public.workers w
     WHERE w.workspace_id IN (SELECT id FROM membership)
       AND w.is_active = true),
    '[]'::jsonb),
  'workspaces', COALESCE(
    (SELECT jsonb_agg(to_jsonb(wsp))
     FROM public.workspaces wsp
     WHERE wsp.id IN (SELECT id FROM membership)),
    '[]'::jsonb),
  'sprints', COALESCE(
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.created_at DESC)
     FROM public.sprints s
     WHERE s.workspace_id IN (SELECT id FROM scope)
       AND s.status IN ('active', 'planning')),
    '[]'::jsonb),
  'settings', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', st.workspace_id,
        'story_points_config', st.story_points_config,
        'flow_config', st.flow_config,
        'enable_cognitive_budget', st.enable_cognitive_budget,
        'velocity_window_days', st.velocity_window_days))
     FROM public.workspace_settings st
     WHERE st.workspace_id IN (SELECT id FROM membership)),
    '[]'::jsonb),
  'statuses', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('id', sr.id, 'status', sr.status))
     FROM status_rows sr),
    '[]'::jsonb),
  'tasks', COALESCE(
    (SELECT jsonb_agg(tk.j ORDER BY tk.id) FROM task_kept tk), '[]'::jsonb),
  'enrichments', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'task_id', er.task_id,
        'story_points', er.story_points,
        'ai_hint', er.ai_hint,
        'hint_sources', er.hint_sources))
     FROM enrichment_rows er),
    '[]'::jsonb),
  'rework', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'task_id', rr.task_id, 'from_column', rr.from_column,
        'to_column', rr.to_column, 'moved_at', rr.moved_at))
     FROM rework_rows rr),
    '[]'::jsonb),
  'waiting_agent_task_ids', COALESCE(
    (SELECT jsonb_agg(w.task_id) FROM waiting w), '[]'::jsonb),
  'truncated', (
    SELECT (SELECT count(*) FROM task_rows) > (SELECT count(*) FROM task_kept)),
  'truncated_count', (
    (SELECT count(*) FROM task_rows) - (SELECT count(*) FROM task_kept))
);
$fn$;

COMMENT ON FUNCTION public.get_workspace_core(bigint, uuid[], uuid) IS
  'Шаг 2 техплана нагрузки: доска (my-data) — задачи, воркеры, доски, спринты, настройки, rework, статусы людей. Профиль резолвится внутри по p_telegram_id; p_workspace_ids NULL = все мои доски. Список задач ограничен бюджетом ответа (truncated/truncated_count).';
