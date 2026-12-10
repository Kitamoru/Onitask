-- ============================================================================
-- 164_complete_subtask.sql
-- onitask · SUB-01: агент закрывает СОБСТВЕННУЮ подзадачу с обязательным
-- результатом, который публикуется в ленту родителя.
--
-- Что было не так (проверено на проде 2026-12-10):
--   1. merge_subtask_on_done (142) читает результат ТОЛЬКО из человеческой
--      task_submissions. Агентский результат (его кладёт complete_subtask в
--      tasks.metadata) триггер не видел вовсе — подзадача закрывалась «молча»,
--      и в ленте родителя не появлялось ничего.
--   2. Автор комментария брался из NEW.assigned_to. У агентской подзадачи
--      исполнителя нет (SUB-01 запрещает назначать подзадачу агенту), поэтому
--      SELECT не находил строку, и COALESCE подставлял ложного
--      «Исполнитель» / author_type = 'human'. Человек видел результат агента
--      подписанным человеком.
--
-- Что здесь:
--   · agent_events_tool_check и рабочий список квоты дополнены
--     'complete_subtask' (аудит иначе молча терялся бы — CHECK отклоняет
--     вставку, а logAgentEvent не роняет вызов);
--   · merge_subtask_on_done переопределён: текст результата =
--     COALESCE(metadata->>'subtask_result', последняя task_submissions.body_text),
--     автор = metadata->>'subtask_result_author' (воркер агента), с откатом на
--     assigned_to для человеческого пути.
--
-- Человеческий путь (submit_task → review_action) не меняется: сдача по-прежнему
-- читается из task_submissions, вложения по-прежнему переезжают на родителя.
--
-- Чего миграция НЕ делает: не запрещает вход подзадачи в «Сделано» без
-- результата и не трогает колонку родителя. Запрет «агент не закрывает
-- подзадачу через move_task» — на агентской поверхности (moveTask.ts);
-- обязательность результата — в complete_subtask (домен).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Аудит: новый инструмент
-- ---------------------------------------------------------------------------
ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    -- доменные мутации агента
    'create_task', 'update_task', 'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'add_relation', 'remove_relation', 'add_comment',
    'complete_subtask',
    'send_message_to_chat', 'bot_command',
    -- read-only инструменты (в журнал не пишут; перечислены для полноты контракта)
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    -- ops (Arch 0.9)
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    -- agent-runtime
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]));

-- ---------------------------------------------------------------------------
-- 2. Квота: complete_subtask — рабочая мутация (закрывает подзадачу)
-- ---------------------------------------------------------------------------
-- Сигнатура не меняется, поэтому достаточно CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION public.check_and_decrement_quota(
  p_workspace_id uuid,
  p_agent_name text,
  p_cost integer DEFAULT 1,
  p_kind text DEFAULT 'work'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_kind text := CASE WHEN p_kind = 'board' THEN 'board' ELSE 'work' END;
  v_work_max int;
  v_board_max int;
  v_work_used int;
  v_board_used int;
  v_max int;
  v_used int;
  v_allowed boolean;
BEGIN
  SELECT
    COALESCE(NULLIF(agent_quotas->>p_agent_name, '')::int, ai_mutations_per_day, 100),
    COALESCE(board_ops_per_day, 500)
  INTO v_work_max, v_board_max
  FROM public.workspace_settings
  WHERE workspace_id = p_workspace_id
  LIMIT 1;

  v_work_max := COALESCE(v_work_max, 100);
  v_board_max := COALESCE(v_board_max, 500);

  SELECT
    COUNT(*) FILTER (
      WHERE tool IN (
        'create_task', 'move_task', 'escalate_task', 'handoff_task',
        'ops_terminal', 'complete_subtask'
      )
    ),
    COUNT(*) FILTER (
      WHERE tool IN (
        'update_task', 'create_subtask', 'delete_task',
        'add_relation', 'remove_relation'
      )
    )
  INTO v_work_used, v_board_used
  FROM public.agent_events
  WHERE workspace_id = p_workspace_id
    AND agent_name = p_agent_name
    AND created_at >= v_day_start
    AND tool IN (
      'create_task', 'move_task', 'escalate_task', 'handoff_task',
      'ops_terminal', 'complete_subtask',
      'update_task', 'create_subtask', 'delete_task',
      'add_relation', 'remove_relation'
    );

  v_max := CASE WHEN v_kind = 'board' THEN v_board_max ELSE v_work_max END;
  v_used := CASE WHEN v_kind = 'board' THEN v_board_used ELSE v_work_used END;
  v_allowed := (v_max - v_used) >= p_cost;

  RETURN jsonb_build_object(
    'success', v_allowed,
    'kind', v_kind,
    'used', v_used,
    'max', v_max,
    'remaining', GREATEST(
      v_max - v_used - CASE WHEN v_allowed THEN p_cost ELSE 0 END, 0
    ),
    'resets_at', v_day_start + interval '1 day',
    'work', jsonb_build_object(
      'used', v_work_used,
      'max', v_work_max,
      'remaining', GREATEST(v_work_max - v_work_used, 0)
    ),
    'board', jsonb_build_object(
      'used', v_board_used,
      'max', v_board_max,
      'remaining', GREATEST(v_board_max - v_board_used, 0)
    )
  );
END;
$function$;

DROP INDEX IF EXISTS public.idx_agent_events_quota;

CREATE INDEX idx_agent_events_quota
  ON public.agent_events (workspace_id, agent_name, created_at)
  WHERE tool IN (
    'create_task', 'move_task', 'escalate_task', 'handoff_task',
    'ops_terminal', 'complete_subtask',
    'update_task', 'create_subtask', 'delete_task',
    'add_relation', 'remove_relation'
  );

GRANT EXECUTE ON FUNCTION public.check_and_decrement_quota(uuid, text, integer, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Слияние результата подзадачи: агентский источник + реальный автор
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.merge_subtask_on_done()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_submission   text;
  v_agent_result text;
  v_agent_author text;
  v_result       text;
  v_body         text;
  v_author_id    uuid;
  v_author_name  text;
  v_author_type  text;
  v_new_files    int := 0;
BEGIN
  -- Только вход в «Сделано» и только для подзадачи.
  -- OLD."column" = 'done' отсекает повторный прогон по уже закрытой строке.
  IF NEW."column" <> 'done' OR OLD."column" = 'done' THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_task_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- 3.1. Вложения → родителю (только строки манифеста: storage_path не зависит
  --      от task_id). Человеческий путь не меняется.
  UPDATE public.task_attachments
     SET task_id       = NEW.parent_task_id,
         submission_id = NULL
   WHERE task_id = NEW.id;
  GET DIAGNOSTICS v_new_files = ROW_COUNT;

  -- 3.2. Текст результата. Агентский (complete_subtask кладёт его в metadata
  --      ТЕМ ЖЕ UPDATE, что и перевод в done — то есть атомарно) имеет приоритет
  --      над человеческой сдачей: у агентской подзадачи сдачи не бывает.
  v_agent_result := NULLIF(left(btrim(COALESCE(NEW.metadata->>'subtask_result', '')), 1200), '');

  SELECT s.body_text INTO v_submission
    FROM public.task_submissions s
   WHERE s.task_id = NEW.id
   ORDER BY s.created_at DESC
   LIMIT 1;
  v_submission := NULLIF(left(btrim(COALESCE(v_submission, '')), 1200), '');

  v_result := COALESCE(v_agent_result, v_submission);

  -- 3.3. Комментарий пишем, если есть что сливать.
  IF v_result IS NULL AND v_new_files = 0 THEN
    RETURN NEW;
  END IF;

  v_body := format('Подзадача %s выполнена', public.task_full_id(NEW.id));
  IF v_result IS NOT NULL THEN
    v_body := v_body || E'\n\n' || v_result;
  END IF;
  IF v_new_files > 0 THEN
    v_body := v_body || E'\n\nФайлы перенесены в задачу: ' || v_new_files;
  END IF;

  -- CHECK task_comments_body_check ограничивает тело 2000 символами.
  v_body := left(v_body, 2000);

  -- 3.4. Автор. Агентский результат подписывается воркером агента из metadata;
  --      человеческий путь — исполнителем подзадачи, как раньше.
  v_agent_author := NULLIF(btrim(COALESCE(NEW.metadata->>'subtask_result_author', '')), '');
  IF v_agent_author IS NOT NULL THEN
    BEGIN
      v_author_id := v_agent_author::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      v_author_id := NULL;
    END;
  END IF;

  IF v_author_id IS NOT NULL THEN
    SELECT w.display_name, w.type
      INTO v_author_name, v_author_type
      FROM public.workers w
     WHERE w.id = v_author_id
     LIMIT 1;
  END IF;

  -- Воркер агента не нашёлся (или автора не передали) — откат на исполнителя.
  IF v_author_name IS NULL THEN
    v_author_id := NULL;
    SELECT w.id, w.display_name, w.type
      INTO v_author_id, v_author_name, v_author_type
      FROM public.workers w
     WHERE w.id = NEW.assigned_to
     LIMIT 1;
  END IF;

  -- 3.5. Идемпотентность: тот же результат второй раз не пишем.
  IF EXISTS (
    SELECT 1 FROM public.task_comments c
     WHERE c.task_id = NEW.parent_task_id
       AND c.source = 'subtask'
       AND c.body = v_body
  ) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.task_comments
    (workspace_id, task_id, author_id, author_name, author_type,
     body, source, consolidated)
  VALUES
    (NEW.workspace_id, NEW.parent_task_id, v_author_id,
     COALESCE(v_author_name, CASE WHEN v_agent_result IS NOT NULL THEN 'Агент' ELSE 'Исполнитель' END),
     COALESCE(v_author_type, CASE WHEN v_agent_result IS NOT NULL THEN 'agent' ELSE 'human' END),
     v_body, 'subtask', false);

  RETURN NEW;
END;
$fn$;

COMMENT ON FUNCTION public.merge_subtask_on_done() IS
  'SUB-01 (142, 164): при входе ПОДЗАДАЧИ в «Сделано» переносит её вложения на задачу-родителя и пишет в ленту родителя комментарий source=''subtask''. Результат: metadata->>''subtask_result'' (агент, complete_subtask) или последняя task_submissions.body_text (человек). Автор: metadata->>''subtask_result_author'' или assigned_to. Колонку родителя НЕ трогает. Идемпотентен по телу комментария.';

-- Триггер из 142 уже существует и навешен на ту же функцию — CREATE OR REPLACE
-- выше его не снимает, пересоздавать не нужно.

-- ============================================================================
-- Верификация
--   SELECT pg_get_constraintdef(oid) FROM pg_constraint
--    WHERE conrelid='public.agent_events'::regclass
--      AND conname='agent_events_tool_check';        -- должен содержать 'complete_subtask'
--   SELECT pg_get_functiondef('public.merge_subtask_on_done'::regproc);
--   SELECT pg_get_functiondef('public.check_and_decrement_quota(uuid,text,integer,text)'::regprocedure);
-- ============================================================================
