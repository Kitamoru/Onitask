-- ============================================================================
-- 196_fix_search_doc_chunks_ambiguous.sql
-- onitask · Исправление search_doc_chunks: при вызове падало
--   42702: column reference "chunk_id" is ambiguous
--   DETAIL: It could refer to either a PL/pgSQL variable or a table column.
-- Причина: RETURNS TABLE(...) объявляет chunk_id/document_id/... выходными
-- переменными PL/pgSQL, и неявные ссылки на столбцы CTE внутри RETURN QUERY
-- конфликтуют с ними. Поиск в проде возвращал internal_error даже на пустом
-- workspace (0 документов), потому что ошибка компилируется до фильтрации.
-- Решение: #variable_conflict use_column — неоднозначные имена трактуются как
-- столбцы запроса. Определение функции при этом не меняется.
-- ============================================================================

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
#variable_conflict use_column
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
  'Гибридный поиск по чанкам документов: pgvector (если передан embedding) + FTS (russian) + trigram/fuzzy, слияние RRF. Только ready-документы workspace. 196: #variable_conflict use_column (42702).';
