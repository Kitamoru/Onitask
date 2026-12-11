-- ============================================================================
-- 167_agent_waits_pickup.sql
-- ONIT-92: задачи, ждущие pull-агента — прозрачность в трёх слоях.
--
-- Назначение задачи на агента без активного коннектора создаёт pending-строку в
-- dispatch_outbox, но никто её не забирает: push-триггер и выборка рантайма
-- работают только с агентами с активным коннектором. Задача висит назначенной,
-- и никто об этом не знает.
--
--   1. Уведомление автору в момент постановки — ветка «иначе» push-триггера
--      кладёт в enrichment_queue job типа bot_notify с alert_type
--      'agent_waits_pickup'. Одна точка на назначение: срабатывает на INSERT в
--      dispatch_outbox, а строка там одна на задачу (uq_dispatch_outbox_one_pending_per_task).
--   2. Бейдж «Ждёт агента» и пункт очереди «Требует внимания» читают вьюху
--      waiting_agent_tasks — она и есть единственный источник признака.
--
-- Запрет назначения на таких агентов отклонён: он закрывает MCP-агентам доступ
-- к задачам с доски.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Вьюха-источник признака «задача ждёт агента»
--    Условия: pending-строка в outbox; открытого исполнения нет; активного
--    коннектора у агента нет (нет вовсе, на паузе, отозван или observer).
--    connector_paused отличает «коннектор на паузе» от «коннектора нет» —
--    у пункта очереди разный текст.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.waiting_agent_tasks AS
SELECT
  o.task_id,
  o.workspace_id,
  t.title,
  t.assigned_to,
  w.display_name AS agent_name,
  o.created_at   AS waiting_since,
  EXISTS (
    SELECT 1
      FROM public.agent_connectors c
     WHERE c.workspace_id = o.workspace_id
       AND c.agent_name   = o.agent_name
       AND c.revoked_at IS NULL
       AND c.is_active
       AND c.is_paused
  ) AS connector_paused
FROM public.dispatch_outbox o
JOIN public.tasks t
  ON t.id = o.task_id
LEFT JOIN public.workers w
  ON w.id = t.assigned_to
 AND w.type = 'agent'
WHERE o.status = 'pending'
  AND t.active_claim_id IS NULL
  AND NOT public.agent_connector_active(o.workspace_id, o.agent_name);

COMMENT ON VIEW public.waiting_agent_tasks IS
  'ONIT-92: задачи с pending-строкой в dispatch_outbox, которые никто не заберёт — у назначенного агента нет активного коннектора и нет открытого исполнения. Источник бейджа «Ждёт агента» и пункта очереди «Требует внимания».';

REVOKE ALL ON public.waiting_agent_tasks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.waiting_agent_tasks TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Push-триггер: ветка «иначе» больше не молчит
--    Тело push-части не меняется (секрет из 092). Уведомление изолировано
--    своим EXCEPTION: сбой записи в очередь не должен помечать строку outbox
--    ошибкой и не должен ломать назначение задачи.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_agent_dispatch_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  -- Только агенты с активным коннектором: pull-рантаймы (MCP/CLI) забирают работу сами.
  IF NOT public.agent_connector_active(NEW.workspace_id, NEW.agent_name) THEN
    -- ONIT-92: агент без активного коннектора задачу сам не заберёт — говорим
    -- об этом автору сразу, а не через 15 минут в очереди.
    BEGIN
      INSERT INTO public.enrichment_queue (workspace_id, type, payload)
      VALUES (
        NEW.workspace_id,
        'bot_notify',
        jsonb_build_object(
          'alert_type',   'agent_waits_pickup',
          'workspace_id', NEW.workspace_id,
          'task_id',      NEW.task_id,
          'agent_name',   NEW.agent_name,
          'outbox_id',    NEW.id
        )
      );
    EXCEPTION WHEN OTHERS THEN
      -- Уведомление — ускорение, а не условие постановки задачи.
      NULL;
    END;
    RETURN NEW;
  END IF;

  PERFORM net.http_post(
    url     := public.get_edge_fn_url() || '/agent-runtime',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(public.get_agent_runtime_secret(), '')
    ),
    body    := jsonb_build_object('mode', 'dispatch', 'outbox_id', NEW.id)
  );

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Push — только ускорение доставки: строка остаётся pending, её подберёт sweeper.
  UPDATE public.dispatch_outbox
  SET error = left('agent push failed: ' || SQLERRM, 500)
  WHERE id = NEW.id;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.trg_agent_dispatch_push() IS
  'Stage 15 + ONIT-92: push в Edge Function agent-runtime для агентов с активным коннектором; для остальных — уведомление автору agent_waits_pickup в enrichment_queue.';

REVOKE ALL ON FUNCTION public.trg_agent_dispatch_push() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trg_agent_dispatch_push() TO service_role;
