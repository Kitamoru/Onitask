-- ============================================================================
-- 188_task_comment_notifications.sql
-- onitask · Комментарии: @упоминания и Telegram-уведомления адресату
--
-- 1. task_comments.mentions uuid[] — явный список упомянутых воркеров.
--    Валидирует роут POST /api/tasks/[id]/comments (активные human-воркеры
--    того же воркспейса, автор исключается, не больше 20).
-- 2. get_task_feed возвращает mentions в payload комментария — для подсветки
--    упоминаний в ленте.
-- 3. AFTER INSERT триггер ставит персональные bot_notify-джобы
--    (alert_type='task_comment', payload.worker_id — получатель).
--    Получатели: упомянутые + assigned_to/created_by/reviewer_id задачи,
--    кроме автора; только активные human-воркеры воркспейса.
--    Упоминание доставляется сразу; обычный комментарий — с задержкой
--    3 минуты и агрегацией нескольких комментариев в один job
--    (один pending на task_id + worker_id).
-- 4. Комментарии агентов/системы (author_type <> 'human') уведомлений
--    не порождают.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Колонка mentions
-- ---------------------------------------------------------------------------

ALTER TABLE public.task_comments
  ADD COLUMN IF NOT EXISTS mentions uuid[] NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'task_comments_mentions_limit'
      AND conrelid = 'public.task_comments'::regclass
  ) THEN
    ALTER TABLE public.task_comments
      ADD CONSTRAINT task_comments_mentions_limit
      CHECK (cardinality(mentions) <= 20);
  END IF;
END $$;

COMMENT ON COLUMN public.task_comments.mentions IS
  'workers.id упомянутых в комментарии (до 20). Валидируется роутом при вставке; снимок нужен для подсветки и уведомлений.';

-- ---------------------------------------------------------------------------
-- 2. Один pending job на (task_id, worker_id) для alert_type='task_comment'
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS uq_enrichment_queue_task_comment_pending
  ON public.enrichment_queue ((payload->>'task_id'), (payload->>'worker_id'))
  WHERE type = 'bot_notify'
    AND status = 'pending'
    AND payload->>'alert_type' = 'task_comment';

-- ---------------------------------------------------------------------------
-- 3. Upsert джобы уведомления о комментарии (агрегация в pending-окне)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.upsert_task_comment_notify_job(
  p_workspace_id uuid,
  p_task_id      uuid,
  p_worker_id    uuid,
  p_comment_id   uuid,
  p_author_name  text,
  p_excerpt      text,
  p_is_mention   boolean,
  p_scheduled_at timestamptz
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.enrichment_queue
  SET payload = payload || jsonb_build_object(
        'comment_id', p_comment_id,
        'author_name', p_author_name,
        'excerpt', p_excerpt,
        'is_mention', COALESCE((payload->>'is_mention')::boolean, false) OR p_is_mention,
        'comment_count', COALESCE((payload->>'comment_count')::integer, 1) + 1
      ),
      scheduled_at = LEAST(scheduled_at, p_scheduled_at)
  WHERE workspace_id = p_workspace_id
    AND type = 'bot_notify'
    AND status = 'pending'
    AND payload->>'alert_type' = 'task_comment'
    AND payload->>'task_id' = p_task_id::text
    AND payload->>'worker_id' = p_worker_id::text;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated > 0 THEN
    RETURN;
  END IF;

  BEGIN
    INSERT INTO public.enrichment_queue (workspace_id, type, payload, status, scheduled_at)
    VALUES (
      p_workspace_id,
      'bot_notify',
      jsonb_build_object(
        'workspace_id', p_workspace_id,
        'alert_type', 'task_comment',
        'task_id', p_task_id,
        'comment_id', p_comment_id,
        'worker_id', p_worker_id,
        'author_name', p_author_name,
        'excerpt', p_excerpt,
        'is_mention', p_is_mention,
        'comment_count', 1
      ),
      'pending',
      p_scheduled_at
    );
  EXCEPTION WHEN unique_violation THEN
    -- Гонка двух параллельных комментариев: job уже создан соседней
    -- транзакцией — дозаливаем в него данные текущего комментария.
    UPDATE public.enrichment_queue
    SET payload = payload || jsonb_build_object(
          'comment_id', p_comment_id,
          'author_name', p_author_name,
          'excerpt', p_excerpt,
          'is_mention', COALESCE((payload->>'is_mention')::boolean, false) OR p_is_mention,
          'comment_count', COALESCE((payload->>'comment_count')::integer, 1) + 1
        ),
        scheduled_at = LEAST(scheduled_at, p_scheduled_at)
    WHERE workspace_id = p_workspace_id
      AND type = 'bot_notify'
      AND status = 'pending'
      AND payload->>'alert_type' = 'task_comment'
      AND payload->>'task_id' = p_task_id::text
      AND payload->>'worker_id' = p_worker_id::text;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Триггер на новый человеческий комментарий
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enqueue_task_comment_notifications()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_recipient   record;
  v_mentioned   boolean;
  v_scheduled   timestamptz;
  v_excerpt     text;
BEGIN
  v_excerpt := left(regexp_replace(NEW.body, '[[:space:]]+', ' ', 'g'), 160);

  FOR v_recipient IN
    SELECT DISTINCT w.id AS worker_id
    FROM (
      SELECT unnest(COALESCE(NEW.mentions, '{}'::uuid[])) AS worker_id
      UNION
      SELECT t.assigned_to FROM public.tasks t WHERE t.id = NEW.task_id
      UNION
      SELECT t.created_by  FROM public.tasks t WHERE t.id = NEW.task_id
      UNION
      SELECT t.reviewer_id FROM public.tasks t WHERE t.id = NEW.task_id
    ) src
    JOIN public.workers w ON w.id = src.worker_id
    WHERE w.workspace_id = NEW.workspace_id
      AND w.type = 'human'
      AND w.is_active = true
      AND w.id IS DISTINCT FROM NEW.author_id
  LOOP
    v_mentioned := NEW.author_id IS NOT NULL
      AND v_recipient.worker_id = ANY(COALESCE(NEW.mentions, '{}'::uuid[]));
    v_scheduled := CASE
      WHEN v_mentioned THEN now()
      ELSE now() + interval '3 minutes'
    END;

    PERFORM public.upsert_task_comment_notify_job(
      NEW.workspace_id,
      NEW.task_id,
      v_recipient.worker_id,
      NEW.id,
      NEW.author_name,
      v_excerpt,
      v_mentioned,
      v_scheduled
    );
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_comment_notify ON public.task_comments;
CREATE TRIGGER trg_task_comment_notify
  AFTER INSERT ON public.task_comments
  FOR EACH ROW
  WHEN (NEW.author_type = 'human' AND NEW.deleted_at IS NULL)
  EXECUTE FUNCTION public.enqueue_task_comment_notifications();

-- ---------------------------------------------------------------------------
-- 5. Фид: mentions в payload комментария
-- ---------------------------------------------------------------------------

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
  'Единый фид вкладки «Комментарии»: task_comments + task_column_history + agent_events (7д). 188: payload комментария содержит mentions (uuid[] упомянутых). Keyset-пагинация по (created_at, item_id) DESC. AGENT-08.';

REVOKE EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) TO authenticated, service_role;
ALTER FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) SET search_path = '';

-- ---------------------------------------------------------------------------
-- 6. Привилегии и комментарии
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.upsert_task_comment_notify_job(uuid, uuid, uuid, uuid, text, text, boolean, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enqueue_task_comment_notifications() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.upsert_task_comment_notify_job(uuid, uuid, uuid, uuid, text, text, boolean, timestamptz) IS
  '188: создаёт/агрегирует pending bot_notify-джоб alert_type=task_comment для (task_id, worker_id).';
COMMENT ON FUNCTION public.enqueue_task_comment_notifications() IS
  '188: AFTER INSERT task_comments (human) — ставит персональные уведомления упомянутым и заинтересованным сторонам задачи.';
