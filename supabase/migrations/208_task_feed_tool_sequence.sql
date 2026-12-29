-- ============================================================================
-- 208_task_feed_tool_sequence.sql
-- onitask · Фид «Комментарии»: последовательность вызовов инструментов одной строкой
--
-- 207 скрыл служебные agent_events полностью. Но полезно видеть, что агент
-- делал в прогоне: группируем соседние вызовы web_search/web_fetch в одну
-- запись с run-length-сжатием последовательности:
--   web_search ×8 → web_fetch ×3 → web_search ×2
-- Одна строка на непрерывную серию вызовов внутри прогона (run_id/execution_id),
-- а не строка на каждый вызов. Значимые действия (create_xlsx, submit_result,
-- add_relation и т.п.) остаются отдельными строками и разрывают серию.
-- Остальной шум (ops_*, agent_run_*, human_* дубли, move_task, add_comment)
-- по-прежнему не показывается; сами события пишутся в agent_events как раньше.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_task_feed(
  p_task_id        uuid,
  p_cursor_created timestamptz DEFAULT NULL,
  p_cursor_id      text        DEFAULT NULL,
  p_limit          integer     DEFAULT 30
)
RETURNS TABLE (
  item_id     text,
  kind        text,      -- 'comment' | 'status' | 'agent'
  author_id   uuid,
  author_name text,
  author_type text,      -- 'human' | 'agent' | 'system'
  body        text,
  created_at  timestamptz,
  edited_at   timestamptz,
  payload     jsonb
)
LANGUAGE sql STABLE AS $$
  WITH agent_events_window AS (
    SELECT
      a.id,
      a.tool,
      a.summary,
      a.created_at,
      a.metadata,
      COALESCE(w.display_name, a.agent_name) AS author_name,
      CASE
        WHEN a.tool = ANY (ARRAY[
          -- доменные действия над задачей/доской
          'create_task', 'create_tasks', 'create_subtask', 'complete_subtask',
          'update_task', 'update_tasks', 'delete_task',
          'escalate_task', 'handoff_task', 'undo',
          'add_relation', 'remove_relation',
          'send_message_to_chat', 'bot_command',
          -- артефакты и KB
          'attach_task_file', 'update_doc_section',
          'submit_result', 'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx'
        ]::text[]) THEN 'action'
        WHEN a.tool IN ('web_search', 'web_fetch') THEN 'tool'
        ELSE 'hidden'
      END AS visibility,
      COALESCE(a.metadata->>'run_id', a.metadata->>'execution_id', a.id::text) AS run_key
    FROM public.agent_events a
    LEFT JOIN public.workers w
      ON w.id::text = a.metadata->>'actor_worker_id'
    WHERE a.task_id = p_task_id
      AND a.is_undone = false
      AND a.created_at > now() - interval '7 days'
  ),
  visible_agent_events AS (
    SELECT
      e.*,
      row_number() OVER (ORDER BY e.created_at, e.id) AS rn
    FROM agent_events_window e
    WHERE e.visibility IN ('action', 'tool')
  ),
  -- Соседние tool-вызовы одного прогона получают одинаковый block_no;
  -- значимое действие между ними разрывает серию (rn меняется скачком).
  tool_calls AS (
    SELECT
      v.*,
      v.rn - row_number() OVER (PARTITION BY v.run_key ORDER BY v.rn) AS block_no
    FROM visible_agent_events v
    WHERE v.visibility = 'tool'
  ),
  tool_call_boundaries AS (
    SELECT
      t.*,
      CASE
        WHEN t.tool IS DISTINCT FROM lag(t.tool) OVER (
          PARTITION BY t.run_key, t.block_no ORDER BY t.rn
        ) THEN 1 ELSE 0
      END AS is_new_segment
    FROM tool_calls t
  ),
  tool_call_segments AS (
    SELECT
      b.*,
      sum(b.is_new_segment) OVER (
        PARTITION BY b.run_key, b.block_no ORDER BY b.rn
      ) AS segment_no
    FROM tool_call_boundaries b
  ),
  tool_call_runs AS (
    SELECT
      run_key,
      block_no,
      segment_no,
      tool,
      count(*)::int AS calls,
      min(rn) AS first_rn
    FROM tool_call_segments
    GROUP BY run_key, block_no, segment_no, tool
  ),
  tool_block_bodies AS (
    SELECT
      run_key,
      block_no,
      string_agg(
        tool || CASE WHEN calls > 1 THEN ' ×' || calls::text ELSE '' END,
        ' → ' ORDER BY first_rn
      ) AS body,
      sum(calls)::int AS call_count
    FROM tool_call_runs
    GROUP BY run_key, block_no
  ),
  tool_block_rows AS (
    SELECT
      (array_agg(t.id::text ORDER BY t.created_at DESC, t.id DESC))[1] AS item_id,
      (array_agg(t.author_name ORDER BY t.created_at DESC, t.id DESC))[1] AS author_name,
      b.body,
      max(t.created_at) AS created_at,
      b.call_count
    FROM tool_calls t
    JOIN tool_block_bodies b
      ON b.run_key = t.run_key
     AND b.block_no = t.block_no
    GROUP BY t.run_key, t.block_no, b.body, b.call_count
  ),
  agent_rows AS (
    -- Значимые действия агента — как в 207, отдельными строками
    SELECT
      v.id::text AS item_id,
      v.author_name,
      COALESCE(v.summary, v.tool) AS body,
      v.created_at,
      jsonb_build_object('tool', v.tool) AS payload
    FROM visible_agent_events v
    WHERE v.visibility = 'action'

    UNION ALL

    -- Серия однотипных tool-вызовов — одной строкой
    SELECT
      r.item_id,
      r.author_name,
      r.body,
      r.created_at,
      jsonb_build_object(
        'tool', 'tool_sequence',
        'calls', r.call_count
      ) AS payload
    FROM tool_block_rows r
  )
  SELECT * FROM (
    -- а) Комментарии (durable) — алиасы задают имена колонок UNION
    SELECT
      c.id::text           AS item_id,
      'comment'::text      AS kind,
      c.author_id          AS author_id,
      c.author_name        AS author_name,
      c.author_type        AS author_type,
      c.body               AS body,
      c.created_at         AS created_at,
      c.edited_at          AS edited_at,
      jsonb_build_object(
        'source', c.source,
        'ref_task_id', c.ref_task_id,
        'parent_id', c.parent_id,
        'mentions', COALESCE(to_jsonb(c.mentions), '[]'::jsonb)
      )                    AS payload
    FROM public.task_comments c
    WHERE c.task_id = p_task_id
      AND c.deleted_at IS NULL

    UNION ALL

    -- б) Хроника статусов (durable; task_column_history, НЕ task_events)
    SELECT
      h.id::text,
      'status'::text,
      h.moved_by,
      COALESCE(w.display_name, 'Система'),
      COALESCE(w.type, 'system'),
      NULL::text,
      h.moved_at,
      NULL::timestamptz,
      jsonb_build_object('from_column', h.from_column, 'to_column', h.to_column)
    FROM public.task_column_history h
    LEFT JOIN public.workers w ON w.id = h.moved_by
    WHERE h.task_id = p_task_id

    UNION ALL

    -- в) Агентская активность (transient, окно 7 дней по retention)
    SELECT
      ar.item_id,
      'agent'::text,
      NULL::uuid,
      ar.author_name,
      'agent'::text,
      ar.body,
      ar.created_at,
      NULL::timestamptz,
      ar.payload
    FROM agent_rows ar
  ) feed
  WHERE
    (
      p_cursor_created IS NULL
      OR feed.created_at < p_cursor_created
      OR (feed.created_at = p_cursor_created AND feed.item_id < p_cursor_id)
    )
  ORDER BY feed.created_at DESC, feed.item_id DESC
  LIMIT LEAST(GREATEST(p_limit, 1), 100);
$$;

COMMENT ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) IS
  'Единый фид вкладки «Комментарии»: task_comments + task_column_history + agent_events (7д). 188: mentions в payload комментария. 207: только значимые agent_events (allowlist). 208: серии web_search/web_fetch одного прогона свёрнуты в одну строку (tool_sequence, RLE). Keyset-пагинация по (created_at, item_id) DESC. AGENT-08.';

REVOKE EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) TO authenticated, service_role;
ALTER FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) SET search_path = '';
