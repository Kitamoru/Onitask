-- ============================================================================
-- 228_agent_enrichment_policy.sql
-- onitask · политика обогащения agent-created задач (ТР 2027-01-02):
--   - BEFORE UPDATE OF assigned_to: agent-created light/skip → standard при
--     назначении человека-исполнителя (в том же UPDATE, без вложенного UPDATE);
--   - AFTER UPDATE: существующий enqueue-триггер с assigned_to в списке колонок
--     видит NEW.enrichment_strategy='standard' и ставит card-job priority=100;
--   - обычное переназначение standard/человеческих задач job не создаёт.
-- Ручной skip на agent-created задаче при назначении человека тоже апгрейдится
-- (осознанный трейд-офф, маркера политики нет).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.tasks_upgrade_agent_enrichment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new_assignee_type text;
  v_old_assignee_type text;
  v_creator_type text;
BEGIN
  IF OLD.assigned_to IS NOT DISTINCT FROM NEW.assigned_to THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_task_id IS NOT NULL
     OR NEW."column" = 'done'
     OR NEW.assigned_to IS NULL
     OR OLD.enrichment_strategy NOT IN ('light', 'skip')
     OR NEW.enrichment_strategy IS DISTINCT FROM OLD.enrichment_strategy THEN
    RETURN NEW;
  END IF;

  SELECT w.type INTO v_new_assignee_type
    FROM public.workers w
   WHERE w.id = NEW.assigned_to
     AND w.workspace_id = NEW.workspace_id;
  IF v_new_assignee_type IS DISTINCT FROM 'human' THEN
    RETURN NEW;
  END IF;

  IF OLD.assigned_to IS NOT NULL THEN
    SELECT w.type INTO v_old_assignee_type
      FROM public.workers w
     WHERE w.id = OLD.assigned_to
       AND w.workspace_id = NEW.workspace_id;
    IF v_old_assignee_type = 'human' THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT w.type INTO v_creator_type
    FROM public.workers w
   WHERE w.id = NEW.created_by
     AND w.workspace_id = NEW.workspace_id;
  IF v_creator_type IS DISTINCT FROM 'agent' THEN
    RETURN NEW;
  END IF;

  NEW.enrichment_strategy := 'standard';
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.tasks_upgrade_agent_enrichment() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_tasks_upgrade_agent_enrichment ON public.tasks;
CREATE TRIGGER trg_tasks_upgrade_agent_enrichment
  BEFORE UPDATE OF assigned_to ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.tasks_upgrade_agent_enrichment();

COMMENT ON FUNCTION public.tasks_upgrade_agent_enrichment() IS
  'Политика agent-created (228): agent-created light/skip при назначении человека-исполнителя переходит в standard (кроме подзадач и done).';

-- AFTER-триггер обязан включать assigned_to в список колонок: BEFORE-триггер
-- меняет NEW.enrichment_strategy в рамках того же UPDATE, и только так
-- существующее WHEN-условие (OLD.enrichment_strategy IS DISTINCT FROM NEW...)
-- увидит апгрейд. Обычное переназначение standard не проходит WHEN.
DROP TRIGGER IF EXISTS trg_tasks_enqueue_enrichment_update ON public.tasks;
CREATE TRIGGER trg_tasks_enqueue_enrichment_update
  AFTER UPDATE OF title, description, is_inbox, needs_human, enrichment_strategy, assigned_to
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

-- Rollback (вручную, при необходимости):
--   DROP TRIGGER IF EXISTS trg_tasks_upgrade_agent_enrichment ON public.tasks;
--   DROP FUNCTION IF EXISTS public.tasks_upgrade_agent_enrichment();
--   DROP TRIGGER IF EXISTS trg_tasks_enqueue_enrichment_update ON public.tasks;
--   CREATE TRIGGER trg_tasks_enqueue_enrichment_update
--     AFTER UPDATE OF title, description, is_inbox, needs_human, enrichment_strategy
--     ON public.tasks FOR EACH ROW
--     WHEN (NEW.parent_task_id IS NULL AND (
--       OLD.title IS DISTINCT FROM NEW.title OR
--       OLD.description IS DISTINCT FROM NEW.description OR
--       (OLD.is_inbox IS DISTINCT FROM NEW.is_inbox AND NEW.is_inbox = false) OR
--       OLD.needs_human IS DISTINCT FROM NEW.needs_human OR
--       (OLD.enrichment_strategy IS DISTINCT FROM NEW.enrichment_strategy
--        AND COALESCE(NEW.enrichment_strategy, 'standard') = 'standard')
--     ))
--     EXECUTE FUNCTION public.tasks_enqueue_enrichment();
--   UPDATE public.tasks t
--      SET enrichment_strategy = 'standard'
--     FROM public.workers w
--    WHERE t.created_by = w.id AND w.type = 'agent'
--      AND t.enrichment_strategy IN ('light', 'skip')
--      AND t.parent_task_id IS NULL AND t."column" <> 'done';
