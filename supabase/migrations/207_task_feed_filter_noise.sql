-- ============================================================================
-- 207_task_feed_filter_noise.sql
-- onitask · Фид «Комментарии»: убрать служебный шум агентских событий
--
-- Проблема: get_task_feed (076/088/188) отдавал КАЖДОЕ agent_events за 7 дней.
-- Прогон hosted-агента писал десятки web_search/web_fetch/agent_run_*/ops_*
-- и превращал вкладку «Комментарии» в полотно однотипных строк. Плюс часть
-- событий дублировала durable-источники: add_comment — пузырь task_comments,
-- move_task — task_column_history, human_checkpoint_*/human_unblock — системный
-- комментарий и строку статуса.
--
-- Решение: в ветке agent_events оставить явный whitelist значимых действий
-- агента (создание/правка/связи/эскалация/артефакты/результат). Служебные
-- вызовы инструментов, ops- и runtime-lifecycle-события, read-only вызовы и
-- дубли durable-строк скрываются только на чтении: сами agent_events
-- продолжают писаться (аудит, квоты, rate-limit, get_task_context, undo).
-- Новый агентский инструмент попадёт в ленту только после явного добавления
-- в allowlist ниже.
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

    -- в) Агентская активность (transient, окно 7 дней по retention).
    -- 207: только значимые действия; весь служебный шум скрыт на чтении.
    SELECT
      a.id::text,
      'agent'::text,
      NULL::uuid,
      COALESCE(w.display_name, a.agent_name),
      'agent'::text,
      COALESCE(a.summary, a.tool),
      a.created_at,
      NULL::timestamptz,
      jsonb_build_object('tool', a.tool)
    FROM public.agent_events a
    LEFT JOIN public.workers w
      ON w.id::text = a.metadata->>'actor_worker_id'
    WHERE a.task_id = p_task_id
      AND a.is_undone = false
      AND a.created_at > now() - interval '7 days'
      AND a.tool = ANY (ARRAY[
        -- доменные действия над задачей/доской
        'create_task', 'create_tasks', 'create_subtask', 'complete_subtask',
        'update_task', 'update_tasks', 'delete_task',
        'escalate_task', 'handoff_task', 'undo',
        'add_relation', 'remove_relation',
        'send_message_to_chat', 'bot_command',
        -- артефакты и KB
        'attach_task_file', 'update_doc_section',
        'submit_result', 'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx'
      ]::text[])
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
  'Единый фид вкладки «Комментарии»: task_comments + task_column_history + agent_events (7д). 188: payload комментария содержит mentions. 207: в agent_events только значимые действия (allowlist), служебные tool-call/ops/runtime-события и дубли durable-строк скрыты. Keyset-пагинация по (created_at, item_id) DESC. AGENT-08.';

REVOKE EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) TO authenticated, service_role;
ALTER FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) SET search_path = '';
