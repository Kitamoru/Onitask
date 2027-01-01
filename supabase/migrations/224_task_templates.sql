-- ============================================================================
-- 224_task_templates.sql
-- onitask · Шаблоны задач с чек-листом (SUB-01: ≤10 подзадач на задачу).
--
--   task_templates — workspace-scoped шаблоны (name/description метаданные +
--   title/description_template/priority/tags/complexity/cognitive_weight и
--   checklist jsonb [{title, description?}] ≤10 пунктов).
--   RLS service-only; права (owner/admin на изменение, участники на list/apply)
--   проверяют доменные тулы.
--
-- RPC create_task_from_template — атомарно создаёт родительскую задачу и
-- подзадачи из checklist (одна транзакция: без частичного успеха), с теми же
-- правилами SUB-01 (reviewer_id = автор родителя, только если человек;
-- assigned_to подзадач NULL; source из допустимого CHECK). Service-role only.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.task_templates (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name                text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description         text        CHECK (description IS NULL OR char_length(description) <= 500),
  title               text        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  description_template text       CHECK (description_template IS NULL OR char_length(description_template) <= 20000),
  priority            text        NOT NULL DEFAULT 'medium'
                                  CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  tags                text[]      NOT NULL DEFAULT '{}'::text[],
  complexity          integer     CHECK (complexity IS NULL OR complexity BETWEEN 1 AND 3),
  cognitive_weight    integer     NOT NULL DEFAULT 1 CHECK (cognitive_weight BETWEEN 0 AND 3),
  checklist           jsonb       NOT NULL DEFAULT '[]'::jsonb
                                  CHECK (jsonb_typeof(checklist) = 'array' AND jsonb_array_length(checklist) <= 10),
  is_archived         boolean     NOT NULL DEFAULT false,
  created_by          uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  updated_by          uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_templates_workspace_archived
  ON public.task_templates (workspace_id, is_archived);
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_templates_workspace_name_active
  ON public.task_templates (workspace_id, lower(name))
  WHERE is_archived = false;
CREATE INDEX IF NOT EXISTS idx_task_templates_created_by
  ON public.task_templates (created_by);

DROP TRIGGER IF EXISTS trg_task_templates_updated_at ON public.task_templates;
CREATE TRIGGER trg_task_templates_updated_at
  BEFORE UPDATE ON public.task_templates
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.task_templates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.task_templates FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.task_templates TO service_role;

COMMENT ON TABLE public.task_templates IS
  'Шаблоны задач workspace с чек-листом (≤10 подзадач, SUB-01). Service-only.';

CREATE OR REPLACE FUNCTION public.create_task_from_template(
  p_workspace_id uuid,
  p_title text,
  p_description text,
  p_priority text,
  p_tags text[],
  p_complexity integer,
  p_cognitive_weight integer,
  p_column text,
  p_created_by uuid,
  p_assigned_to uuid,
  p_deadline timestamptz,
  p_sprint_id uuid,
  p_source text,
  p_subtasks jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task_number integer;
  v_task_id uuid;
  v_prefix text;
  v_reviewer_id uuid;
  v_author_type text;
  v_author_active boolean;
  v_subtask jsonb;
  v_subtasks jsonb := '[]'::jsonb;
  v_index integer := 0;
  v_sub_id uuid;
  v_title text;
  v_sub_title text;
  v_sub_description text;
  v_created_at timestamptz;
BEGIN
  IF p_workspace_id IS NULL THEN
    RAISE EXCEPTION 'invalid_workspace';
  END IF;
  v_title := btrim(COALESCE(p_title, ''));
  IF v_title = '' OR char_length(v_title) > 500 THEN
    RAISE EXCEPTION 'invalid_title';
  END IF;
  IF p_column IS NULL OR p_column NOT IN ('backlog', 'in_progress', 'review') THEN
    RAISE EXCEPTION 'invalid_column';
  END IF;
  IF p_priority IS NULL OR p_priority NOT IN ('low', 'medium', 'high', 'critical') THEN
    RAISE EXCEPTION 'invalid_priority';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('nl', 'voice', 'manual', 'mcp', 'bot') THEN
    RAISE EXCEPTION 'invalid_source';
  END IF;
  IF p_subtasks IS NULL OR jsonb_typeof(p_subtasks) <> 'array' THEN
    p_subtasks := '[]'::jsonb;
  END IF;
  IF jsonb_array_length(p_subtasks) > 10 THEN
    RAISE EXCEPTION 'too_many_subtasks';
  END IF;
  IF p_created_by IS NOT NULL THEN
    SELECT type, is_active INTO v_author_type, v_author_active
    FROM public.workers
    WHERE id = p_created_by AND workspace_id = p_workspace_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid_created_by';
    END IF;
  ELSE
    v_author_type := NULL;
  END IF;
  IF p_assigned_to IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.workers
      WHERE id = p_assigned_to AND workspace_id = p_workspace_id AND is_active = true
    ) THEN
      RAISE EXCEPTION 'invalid_assignee';
    END IF;
  END IF;
  IF p_sprint_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.sprints
      WHERE id = p_sprint_id AND workspace_id = p_workspace_id
    ) THEN
      RAISE EXCEPTION 'invalid_sprint';
    END IF;
  END IF;

  SELECT public.next_task_number(p_workspace_id) INTO v_task_number;
  INSERT INTO public.tasks (
    workspace_id, task_number, title, description, raw_input, "column", priority,
    assigned_to, created_by, tags, deadline, complexity, is_inbox, is_blocked,
    source, enrichment_strategy, cognitive_weight, version, sprint_id
  ) VALUES (
    p_workspace_id, v_task_number, v_title, p_description,
    v_title || E'\n' || COALESCE(p_description, ''),
    p_column, p_priority, p_assigned_to, p_created_by,
    COALESCE(p_tags, '{}'::text[]), p_deadline, p_complexity,
    false, false, p_source, 'standard', GREATEST(0, LEAST(3, COALESCE(p_cognitive_weight, 1))), 1, p_sprint_id
  )
  RETURNING id, created_at INTO v_task_id, v_created_at;

  IF p_created_by IS NOT NULL AND v_author_type = 'human' THEN
    v_reviewer_id := p_created_by;
  ELSE
    v_reviewer_id := NULL;
  END IF;

  SELECT w.task_prefix INTO v_prefix FROM public.workspaces w WHERE w.id = p_workspace_id;

  FOR v_subtask IN SELECT value FROM jsonb_array_elements(p_subtasks) LOOP
    v_index := v_index + 1;
    IF jsonb_typeof(v_subtask) <> 'object' THEN
      RAISE EXCEPTION 'invalid_subtask';
    END IF;
    v_sub_title := btrim(COALESCE(v_subtask->>'title', ''));
    IF v_sub_title = '' OR char_length(v_sub_title) > 500 THEN
      RAISE EXCEPTION 'invalid_subtask';
    END IF;
    IF v_subtask->>'description' IS NULL OR btrim(v_subtask->>'description') = '' THEN
      v_sub_description := v_sub_title;
    ELSE
      v_sub_description := left(btrim(v_subtask->>'description'), 20000);
    END IF;
    INSERT INTO public.tasks (
      workspace_id, title, description, "column", is_inbox, parent_task_id,
      subtask_index, assigned_to, reviewer_id, cognitive_weight, source, created_by,
      tags, priority, raw_input, enrichment_strategy, version
    ) VALUES (
      p_workspace_id, v_sub_title, v_sub_description, 'backlog', false, v_task_id,
      v_index, NULL, v_reviewer_id, 1, p_source, p_created_by,
      '{}'::text[], 'medium', v_sub_title, 'standard', 1
    )
    RETURNING id INTO v_sub_id;
    v_subtasks := v_subtasks || jsonb_build_array(
      jsonb_build_object(
        'id', v_sub_id,
        'subtask_index', v_index,
        'title', v_sub_title,
        'column', 'backlog'
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'task', jsonb_build_object(
      'id', v_task_id,
      'task_number', v_task_number,
      'full_id', COALESCE(v_prefix, 'TASK') || '-' || v_task_number::text,
      'title', v_title,
      'column', p_column,
      'priority', p_priority,
      'subtask_count', v_index,
      'created_at', v_created_at,
      'version', 1
    ),
    'subtasks', v_subtasks
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_task_from_template(
  uuid, text, text, text, text[], integer, integer, text, uuid, uuid, timestamptz, uuid, text, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_task_from_template(
  uuid, text, text, text, text[], integer, integer, text, uuid, uuid, timestamptz, uuid, text, jsonb
) TO service_role;

COMMENT ON FUNCTION public.create_task_from_template(
  uuid, text, text, text, text[], integer, integer, text, uuid, uuid, timestamptz, uuid, text, jsonb
) IS
  'Атомарно создаёт задачу и подзадачи из чек-листа (SUB-01, ≤10). Используется apply_task_template и recurring sweep. Service-role only.';
