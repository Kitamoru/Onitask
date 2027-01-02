-- ============================================================================
-- 226_ai_hint_v2.sql
-- onitask · ai_hint v2: поля аудита подсказки, дедупликация/дебаунс очереди,
-- lifecycle-триггеры (insert/update/комментарии/возврат из ревью/reopen).
-- Решения: guard агентских задач (ADR-2026-09-29 сохранён), light не обогащается
-- фоновыми событиями, inbox не обогащается до выхода из inbox.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Поля подсказки в task_enrichments
-- ---------------------------------------------------------------------------
ALTER TABLE public.task_enrichments
  ADD COLUMN IF NOT EXISTS prompt_version text,
  ADD COLUMN IF NOT EXISTS task_version int,
  ADD COLUMN IF NOT EXISTS hint_truncated boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hint_null_reason text,
  ADD COLUMN IF NOT EXISTS hint_evidence_card text,
  ADD COLUMN IF NOT EXISTS evidence_hash text,
  ADD COLUMN IF NOT EXISTS option_fallback boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hint_options_count int;

ALTER TABLE public.task_enrichments
  DROP CONSTRAINT IF EXISTS task_enrichments_hint_null_reason_check;
ALTER TABLE public.task_enrichments
  ADD CONSTRAINT task_enrichments_hint_null_reason_check
  CHECK (hint_null_reason IS NULL OR hint_null_reason = ANY (ARRAY[
    'no_evidence'::text,
    'model_null'::text,
    'rejected_evidence'::text,
    'rejected_standalone'::text,
    'rejected_echo'::text,
    'rejected_grounding'::text,
    'rejected_length'::text,
    'rejected_empty'::text,
    'rejected_all'::text,
    'light'::text,
    'skip'::text
  ]));

-- ---------------------------------------------------------------------------
-- 2. Дедупликация pending card-джобов по задаче
-- ---------------------------------------------------------------------------
DELETE FROM public.enrichment_queue a
USING public.enrichment_queue b
WHERE a.type = 'card' AND b.type = 'card'
  AND a.status = 'pending' AND b.status = 'pending'
  AND a.workspace_id = b.workspace_id
  AND a.payload->>'task_id' = b.payload->>'task_id'
  AND a.id <> b.id
  AND (a.created_at > b.created_at OR (a.created_at = b.created_at AND a.id > b.id));

CREATE UNIQUE INDEX IF NOT EXISTS idx_enrichment_queue_dedup_card
  ON public.enrichment_queue (workspace_id, (payload->>'task_id'))
  WHERE type = 'card' AND status = 'pending';

-- ---------------------------------------------------------------------------
-- 3. Постановка card-job с guard'ами, отложенным cooldown и хвостовым дебаунсом
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enqueue_task_enrichment(
  p_task_id uuid,
  p_delay_seconds int DEFAULT 30,
  p_min_interval_seconds int DEFAULT 0,
  p_require_standard boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_task record;
  v_mode text;
  v_last timestamptz;
  v_sched timestamptz;
  v_inserted int := 0;
BEGIN
  IF pg_catalog.current_setting('app.skip_enrichment_triggers', true) = 'true' THEN
    RETURN false;
  END IF;

  SELECT t.workspace_id, t.parent_task_id, t."column", t.is_inbox,
         t.enrichment_strategy, t.assigned_to
    INTO v_task
    FROM public.tasks t
   WHERE t.id = p_task_id;

  IF NOT FOUND OR v_task.parent_task_id IS NOT NULL OR v_task."column" = 'done'
     OR v_task.is_inbox = true THEN
    RETURN false;
  END IF;

  -- ADR-2026-09-29 (решение пользователя 2027-01-02): задачи с исполнителем-агентом не обогащаем.
  IF v_task.assigned_to IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.workers w
     WHERE w.id = v_task.assigned_to AND w.type = 'agent'
  ) THEN
    RETURN false;
  END IF;

  IF v_task.enrichment_strategy = 'light' THEN
    v_mode := 'light';
  ELSIF COALESCE(v_task.enrichment_strategy, 'standard') = 'standard' THEN
    v_mode := 'standard';
  ELSE
    RETURN false;  -- 'skip' и неизвестные значения не обогащаем
  END IF;

  IF COALESCE(p_require_standard, false) AND v_mode <> 'standard' THEN
    RETURN false;  -- фоновые события обновляют только standard-подсказки
  END IF;

  v_sched := now() + make_interval(secs => GREATEST(COALESCE(p_delay_seconds, 0), 0));
  IF COALESCE(p_min_interval_seconds, 0) > 0 THEN
    SELECT e.enriched_at INTO v_last
      FROM public.task_enrichments e
     WHERE e.task_id = p_task_id;
    IF v_last IS NOT NULL THEN
      v_sched := GREATEST(v_sched, v_last + make_interval(secs => p_min_interval_seconds));
    END IF;
  END IF;

  INSERT INTO public.enrichment_queue (workspace_id, type, payload, status, scheduled_at)
  VALUES (
    v_task.workspace_id,
    'card',
    jsonb_build_object('task_id', p_task_id, 'mode', v_mode),
    'pending',
    v_sched
  )
  ON CONFLICT (workspace_id, (payload->>'task_id')) WHERE type = 'card' AND status = 'pending'
  DO UPDATE SET scheduled_at = GREATEST(enrichment_queue.scheduled_at, EXCLUDED.scheduled_at);

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_task_enrichment(uuid, int, int, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_task_enrichment(uuid, int, int, boolean) TO service_role;

COMMENT ON FUNCTION public.enqueue_task_enrichment(uuid, int, int, boolean) IS
  'ai_hint v2 (226): ставит card-job с guard inbox/done/subtask/skip/agent, отложенным cooldown и хвостовым дебаунсом. cooldown не теряет событие; p_require_standard отсекает light для фоновых событий.';

-- ---------------------------------------------------------------------------
-- 4. Триггеры на tasks
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tasks_enqueue_enrichment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.enqueue_task_enrichment(NEW.id, 0, 0, false);  -- initial: light/standard
  ELSE
    PERFORM public.enqueue_task_enrichment(NEW.id, 30, 0, true);  -- update/reopen/strategy: только standard
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_enqueue_enrichment_insert ON public.tasks;
CREATE TRIGGER trg_tasks_enqueue_enrichment_insert
  AFTER INSERT ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.tasks_enqueue_enrichment();

DROP TRIGGER IF EXISTS trg_tasks_enqueue_enrichment_update ON public.tasks;
CREATE TRIGGER trg_tasks_enqueue_enrichment_update
  AFTER UPDATE OF title, description, is_inbox, needs_human, enrichment_strategy
  ON public.tasks
  FOR EACH ROW
  WHEN (
    NEW.parent_task_id IS NULL AND (
      OLD.title IS DISTINCT FROM NEW.title OR
      OLD.description IS DISTINCT FROM NEW.description OR
      (OLD.is_inbox IS DISTINCT FROM NEW.is_inbox AND NEW.is_inbox = false) OR
      OLD.needs_human IS DISTINCT FROM NEW.needs_human OR
      (OLD.enrichment_strategy IS DISTINCT FROM NEW.enrichment_strategy
       AND COALESCE(NEW.enrichment_strategy, 'standard') = 'standard')
    )
  )
  EXECUTE FUNCTION public.tasks_enqueue_enrichment();

DROP TRIGGER IF EXISTS trg_tasks_enqueue_enrichment_reopen ON public.tasks;
CREATE TRIGGER trg_tasks_enqueue_enrichment_reopen
  AFTER UPDATE OF "column" ON public.tasks
  FOR EACH ROW
  WHEN (OLD."column" = 'done' AND NEW."column" <> 'done')
  EXECUTE FUNCTION public.tasks_enqueue_enrichment();

-- ---------------------------------------------------------------------------
-- 5. Комментарии: только живые source, std/full, standard, дебаунс 30с/cooldown 300с
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.task_comments_enqueue_enrichment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_level text;
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.source IN ('result', 'subtask', 'cron', 'system') THEN
    RETURN NULL;  -- автокомментарии-артефакты LLM не будят (system — только fallback в промпте)
  END IF;
  SELECT ws.data_sharing_level INTO v_level
    FROM public.workspace_settings ws
   WHERE ws.workspace_id = NEW.workspace_id;
  IF COALESCE(v_level, 'standard') = 'minimal' THEN
    RETURN NULL;  -- в minimal комментарии в промпт не идут
  END IF;
  PERFORM public.enqueue_task_enrichment(NEW.task_id, 30, 300, true);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_comments_enqueue_enrichment ON public.task_comments;
CREATE TRIGGER trg_task_comments_enqueue_enrichment
  AFTER INSERT ON public.task_comments
  FOR EACH ROW EXECUTE FUNCTION public.task_comments_enqueue_enrichment();

-- ---------------------------------------------------------------------------
-- 6. Возврат из ревью: обновить history (std/full, standard, 30с/300с)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.task_column_history_enqueue_enrichment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_level text;
BEGIN
  SELECT ws.data_sharing_level INTO v_level
    FROM public.tasks t
    JOIN public.workspace_settings ws ON ws.workspace_id = t.workspace_id
   WHERE t.id = NEW.task_id;
  IF COALESCE(v_level, 'standard') = 'minimal' THEN
    RETURN NULL;  -- history в minimal не собирается
  END IF;
  PERFORM public.enqueue_task_enrichment(NEW.task_id, 30, 300, true);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_column_history_enqueue_enrichment ON public.task_column_history;
CREATE TRIGGER trg_task_column_history_enqueue_enrichment
  AFTER INSERT ON public.task_column_history
  FOR EACH ROW
  WHEN (NEW.from_column = 'review' AND NEW.to_column = 'in_progress')
  EXECUTE FUNCTION public.task_column_history_enqueue_enrichment();
