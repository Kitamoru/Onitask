-- ============================================================================
-- 212_stopped_attention.sql
-- onitask · ONIT-86: карточка «Остановлено» в очереди «Требует внимания».
--
-- Что делает:
--   1) вьюха stopped_tasks — остановленные задачи (metadata.dispatch_blocked=true,
--      не done, нет открытого claim). Отдаёт последний execution, агента,
--      кто/когда остановил, причину остановки и доступность агента для
--      продолжения (исходный агент, иначе любой доступный в воркспейсе);
--   2) RPC operator_resume_stopped_task — «Продолжить»: снимает
--      dispatch_blocked, назначает исходного доступного агента (или любого
--      доступного), ставит pending-доставку (через триггер назначения),
--      пишет системный комментарий. Если доступных агентов нет —
--      ops_error('no_available_agent');
--   3) get_attention_bundle: девятый источник stopped + его задачи в tasks;
--   4) права service_role на новую вьюху и функцию.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Вьюха остановленных задач
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.stopped_tasks AS
SELECT
  t.id AS task_id,
  t.workspace_id,
  t.title,
  t.task_number,
  t.moved_to_column_at,
  COALESCE(
    NULLIF(t.metadata->>'stopped_at', '')::timestamptz,
    NULLIF(t.metadata->'checkpoint_decision'->>'at', '')::timestamptz,
    t.updated_at
  ) AS stopped_at,
  COALESCE(
    NULLIF(t.metadata->>'stopped_by_name', ''),
    NULLIF(t.metadata->'checkpoint_decision'->>'actor_name', '')
  ) AS stopped_by_name,
  COALESCE(
    NULLIF(t.metadata->>'stop_reason', ''),
    NULLIF(t.metadata->'checkpoint_decision'->>'comment', '')
  ) AS stop_reason,
  le.execution_id,
  COALESCE(le.agent_name, aw.agent_name) AS agent_name,
  pick.agent_name AS resume_agent_name,
  (pick.worker_id IS NOT NULL) AS resume_available
FROM public.tasks t
LEFT JOIN LATERAL (
  SELECT e.id AS execution_id, e.agent_name
  FROM public.task_executions e
  WHERE e.task_id = t.id
  ORDER BY e.created_at DESC, e.id DESC
  LIMIT 1
) le ON true
LEFT JOIN LATERAL (
  SELECT substring(w.source_id FROM 8) AS agent_name
  FROM public.workers w
  WHERE w.id = t.assigned_to
    AND w.workspace_id = t.workspace_id
    AND w.type = 'agent'
    AND w.is_active = true
    AND w.source_id LIKE 'agent::%'
  LIMIT 1
) aw ON true
LEFT JOIN LATERAL (
  SELECT w.id AS worker_id, substring(w.source_id FROM 8) AS agent_name
  FROM public.workers w
  WHERE w.workspace_id = t.workspace_id
    AND w.type = 'agent'
    AND w.is_active = true
    AND w.source_id LIKE 'agent::%'
    AND public.agent_connector_active(w.workspace_id, substring(w.source_id FROM 8))
  ORDER BY
    (substring(w.source_id FROM 8) = COALESCE(le.agent_name, aw.agent_name)) DESC,
    w.display_name NULLS LAST,
    w.id
  LIMIT 1
) pick ON true
WHERE COALESCE(t.metadata->>'dispatch_blocked', 'false') = 'true'
  AND t."column" <> 'done'
  AND t.active_claim_id IS NULL;

COMMENT ON VIEW public.stopped_tasks IS
  'ONIT-86: остановленные человеком задачи (dispatch_blocked=true, не done, без открытого claim). Источник карточки «Остановлено» в очереди «Требует внимания». resume_available = есть доступный агент (активный коннектор); resume_agent_name — исходный агент, если доступен, иначе любой доступный.';

REVOKE ALL ON public.stopped_tasks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.stopped_tasks TO service_role;

-- ---------------------------------------------------------------------------
-- 2. RPC «Продолжить»: снять остановку и назначить доступного агента
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.operator_resume_stopped_task(
  p_workspace_id    uuid,
  p_task_id         uuid,
  p_actor_worker_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_task public.tasks%ROWTYPE;
  v_actor public.workers%ROWTYPE;
  v_original_agent text;
  v_target_worker_id uuid;
  v_target_agent_name text;
  v_target_display_name text;
  v_new_version int;
  v_now timestamptz := now();
BEGIN
  IF p_workspace_id IS NULL OR p_task_id IS NULL OR p_actor_worker_id IS NULL THEN
    RETURN public.ops_error('invalid_request', 'workspace, task and actor worker are required.');
  END IF;

  SELECT * INTO v_actor
    FROM public.workers
   WHERE id = p_actor_worker_id
     AND workspace_id = p_workspace_id
     AND type = 'human'
     AND is_active = true
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN public.ops_error('forbidden', 'active human workspace worker not found.');
  END IF;

  SELECT * INTO v_task
    FROM public.tasks
   WHERE id = p_task_id
     AND workspace_id = p_workspace_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN public.ops_error('task_not_found', 'task not found.');
  END IF;

  IF v_task."column" = 'done' THEN
    RETURN public.ops_error('item_not_current', 'completed task cannot be resumed.');
  END IF;
  IF COALESCE(v_task.metadata->>'dispatch_blocked', 'false') <> 'true' THEN
    RETURN public.ops_error('item_not_current', 'task is not stopped.');
  END IF;
  IF v_task.active_claim_id IS NOT NULL THEN
    RETURN public.ops_error('item_not_current', 'task already has an open execution.');
  END IF;

  -- Исходный агент — тот, кто выполнял задачу последним; иначе назначенный.
  SELECT e.agent_name INTO v_original_agent
    FROM public.task_executions e
   WHERE e.task_id = p_task_id
   ORDER BY e.created_at DESC, e.id DESC
   LIMIT 1;
  IF v_original_agent IS NULL THEN
    SELECT substring(w.source_id FROM 8) INTO v_original_agent
      FROM public.workers w
     WHERE w.id = v_task.assigned_to
       AND w.workspace_id = p_workspace_id
       AND w.type = 'agent'
       AND w.is_active = true
       AND w.source_id LIKE 'agent::%'
     LIMIT 1;
  END IF;

  -- Исходный, если доступен; иначе любой доступный агент воркспейса.
  SELECT w.id, substring(w.source_id FROM 8), w.display_name
    INTO v_target_worker_id, v_target_agent_name, v_target_display_name
  FROM public.workers w
  WHERE w.workspace_id = p_workspace_id
    AND w.type = 'agent'
    AND w.is_active = true
    AND w.source_id LIKE 'agent::%'
    AND public.agent_connector_active(w.workspace_id, substring(w.source_id FROM 8))
  ORDER BY
    (substring(w.source_id FROM 8) = v_original_agent) DESC,
    w.display_name NULLS LAST,
    w.id
  LIMIT 1;

  IF v_target_worker_id IS NULL THEN
    RETURN public.ops_error('no_available_agent', 'no active agent with an active connector is available.');
  END IF;

  UPDATE public.tasks
     SET assigned_to = v_target_worker_id,
         needs_human = false,
         escalation_reason = NULL,
         metadata = (COALESCE(metadata, '{}'::jsonb) - 'dispatch_blocked')
           || jsonb_build_object(
                'resumed_by_worker_id', v_actor.id,
                'resumed_by_name', v_actor.display_name,
                'resumed_at', v_now,
                'resumed_agent_name', v_target_agent_name
              ),
         updated_at = v_now
   WHERE id = p_task_id
   RETURNING version INTO v_new_version;

  INSERT INTO public.task_comments (
    workspace_id, task_id, author_id, author_name, author_type, body, source
  ) VALUES (
    p_workspace_id,
    p_task_id,
    v_actor.id,
    v_actor.display_name,
    'human',
    'Выполнение возобновлено — задача назначена агенту «' ||
      COALESCE(NULLIF(v_target_display_name, ''), v_target_agent_name) || '».',
    'system'
  );

  RETURN jsonb_build_object(
    'success', true,
    'task_id', p_task_id,
    'version', v_new_version,
    'target_worker_id', v_target_worker_id,
    'target_agent_name', COALESCE(NULLIF(v_target_display_name, ''), v_target_agent_name),
    'original_agent', v_original_agent,
    'resumed_original', (v_target_agent_name = v_original_agent),
    'updated_at', to_jsonb(v_now)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.operator_resume_stopped_task(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operator_resume_stopped_task(uuid, uuid, uuid)
  TO service_role;

COMMENT ON FUNCTION public.operator_resume_stopped_task(uuid, uuid, uuid) IS
  'ONIT-86: «Продолжить» остановленную задачу — снимает dispatch_blocked, назначает исходного доступного агента (или любого доступного с активным коннектором), триггер назначения ставит pending-доставку, пишет системный комментарий. Нет доступных агентов → ops_error no_available_agent.';

-- ---------------------------------------------------------------------------
-- 3. get_attention_bundle: + источник stopped
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_attention_bundle(
  p_telegram_id bigint,
  p_workspace_ids uuid[] DEFAULT NULL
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
  SELECT p.id AS profile_id
  FROM public.profiles p
  WHERE p.telegram_id = p_telegram_id
),
membership_workers AS (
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
  SELECT DISTINCT s.id
  FROM (
    SELECT m.id FROM membership m WHERE p_workspace_ids IS NULL
    UNION ALL
    SELECT unnest(p_workspace_ids)
  ) s
  WHERE s.id IN (SELECT id FROM membership)
),
review_rows AS (
  SELECT t.id, t.title, t.workspace_id, t.reviewer_id, t.assigned_to,
         t.task_number, t.moved_to_column_at
  FROM public.tasks t
  WHERE t.workspace_id IN (SELECT id FROM scope)
    AND t."column" = 'review'
    AND t.parent_task_id IS NULL
),
escalation_rows AS (
  SELECT v.id, v.title, v.workspace_id, v.escalation_reason, v.assigned_agent,
         v.moved_to_column_at
  FROM public.pending_escalations v
  WHERE v.workspace_id IN (SELECT id FROM scope)
),
orphan_rows AS (
  SELECT v.id, v.title, v.workspace_id, v.assigned_to, v.assignee_name,
         v.moved_to_column_at
  FROM public.orphan_blockers v
  WHERE v.workspace_id IN (SELECT id FROM scope)
),
overload_rows AS (
  SELECT v.id, v.display_name, v.workspace_id, v.total_load, v.threshold
  FROM public.overloaded_workers v
  WHERE v.workspace_id IN (SELECT id FROM scope)
),
failed_rows AS (
  SELECT r.id, r.task_id, r.workspace_id, r.error_code, r.error_text, r.finished_at
  FROM public.agent_runs r
  WHERE r.workspace_id IN (SELECT id FROM scope)
    AND r.status = 'failed'
),
worker_rows AS (
  SELECT w.id, w.workspace_id, w.type, w.display_name, w.source_id, w.role
  FROM public.workers w
  WHERE w.workspace_id IN (SELECT id FROM scope)
    AND w.is_active = true
),
state_rows AS (
  SELECT s.workspace_id, s.item_kind, s.item_ref, s.processed_at, s.snoozed_until
  FROM public.attention_item_state s
  WHERE s.workspace_id IN (SELECT id FROM scope)
),
waiting_rows AS (
  SELECT v.task_id, v.workspace_id, v.title, v.agent_name, v.waiting_since,
         v.connector_paused
  FROM public.waiting_agent_tasks v
  WHERE v.workspace_id IN (SELECT id FROM scope)
),
stopped_rows AS (
  SELECT v.task_id, v.workspace_id, v.title, v.task_number, v.moved_to_column_at,
         v.stopped_at, v.stopped_by_name, v.stop_reason, v.execution_id,
         v.agent_name, v.resume_agent_name, v.resume_available
  FROM public.stopped_tasks v
  WHERE v.workspace_id IN (SELECT id FROM scope)
),
source_task_ids AS (
  SELECT DISTINCT x.id
  FROM (
    SELECT f.task_id AS id FROM failed_rows f WHERE f.task_id IS NOT NULL
    UNION ALL
    SELECT e.id FROM escalation_rows e
    UNION ALL
    SELECT o.id FROM orphan_rows o
    UNION ALL
    SELECT r.id FROM review_rows r
    UNION ALL
    SELECT w.task_id FROM waiting_rows w
    UNION ALL
    SELECT st.task_id FROM stopped_rows st
  ) x
),
bundle_rows AS (
  -- Порядок приоритетов = порядок усечения: первыми под нож идут самые
  -- шумные наборы, служебные (workers) переживают последними.
  SELECT 1 AS prio, 'tasks' AS kind, t.id::text AS row_key,
         jsonb_build_object(
           'id', t.id, 'title', t.title, 'task_number', t.task_number,
           'workspace_id', t.workspace_id, 'created_by', t.created_by,
           'assigned_to', t.assigned_to, 'reviewer_id', t.reviewer_id) AS j
  FROM public.tasks t
  WHERE t.id IN (SELECT id FROM source_task_ids)
  UNION ALL
  SELECT 2, 'escalations', v.id::text,
         jsonb_build_object(
           'id', v.id, 'title', v.title, 'workspace_id', v.workspace_id,
           'escalation_reason', v.escalation_reason, 'assigned_agent', v.assigned_agent,
           'moved_to_column_at', v.moved_to_column_at)
  FROM escalation_rows v
  UNION ALL
  SELECT 3, 'review', v.id::text,
         jsonb_build_object(
           'id', v.id, 'title', v.title, 'workspace_id', v.workspace_id,
           'reviewer_id', v.reviewer_id, 'assigned_to', v.assigned_to,
           'task_number', v.task_number, 'moved_to_column_at', v.moved_to_column_at)
  FROM review_rows v
  UNION ALL
  SELECT 4, 'orphan', v.id::text,
         jsonb_build_object(
           'id', v.id, 'title', v.title, 'workspace_id', v.workspace_id,
           'assigned_to', v.assigned_to, 'assignee_name', v.assignee_name,
           'moved_to_column_at', v.moved_to_column_at)
  FROM orphan_rows v
  UNION ALL
  SELECT 5, 'stopped', COALESCE(v.execution_id::text, v.task_id::text),
         jsonb_build_object(
           'task_id', v.task_id, 'workspace_id', v.workspace_id, 'title', v.title,
           'task_number', v.task_number, 'moved_to_column_at', v.moved_to_column_at,
           'stopped_at', v.stopped_at, 'stopped_by_name', v.stopped_by_name,
           'stop_reason', v.stop_reason, 'execution_id', v.execution_id,
           'agent_name', v.agent_name, 'resume_agent_name', v.resume_agent_name,
           'resume_available', v.resume_available)
  FROM stopped_rows v
  UNION ALL
  SELECT 6, 'waiting_agent', v.task_id::text,
         jsonb_build_object(
           'task_id', v.task_id, 'workspace_id', v.workspace_id, 'title', v.title,
           'agent_name', v.agent_name, 'waiting_since', v.waiting_since,
           'connector_paused', v.connector_paused)
  FROM waiting_rows v
  UNION ALL
  SELECT 7, 'failed', v.id::text,
         jsonb_build_object(
           'id', v.id, 'task_id', v.task_id, 'workspace_id', v.workspace_id,
           'error_code', v.error_code, 'error_text', v.error_text,
           'finished_at', v.finished_at)
  FROM failed_rows v
  UNION ALL
  SELECT 8, 'overload', v.id::text,
         jsonb_build_object(
           'id', v.id, 'display_name', v.display_name, 'workspace_id', v.workspace_id,
           'total_load', v.total_load, 'threshold', v.threshold)
  FROM overload_rows v
  UNION ALL
  SELECT 9, 'state', v.workspace_id::text || ':' || v.item_kind || ':' || v.item_ref::text,
         jsonb_build_object(
           'workspace_id', v.workspace_id, 'item_kind', v.item_kind,
           'item_ref', v.item_ref, 'processed_at', v.processed_at,
           'snoozed_until', v.snoozed_until)
  FROM state_rows v
  UNION ALL
  SELECT 10, 'workers', v.id::text,
         jsonb_build_object(
           'id', v.id, 'workspace_id', v.workspace_id, 'type', v.type,
           'display_name', v.display_name, 'source_id', v.source_id, 'role', v.role)
  FROM worker_rows v
),
bundle_sized AS (
  SELECT br.prio, br.kind, br.row_key, br.j,
         pg_column_size(br.j::text) AS bytes
  FROM bundle_rows br
),
bundle_cum AS (
  SELECT bs.*,
         SUM(bs.bytes) OVER (ORDER BY bs.prio, bs.row_key) AS cum_bytes
  FROM bundle_sized bs
),
bundle_kept AS (
  SELECT bc.kind, bc.j
  FROM bundle_cum bc
  WHERE bc.cum_bytes <= (SELECT max_bytes FROM budget)
)
SELECT jsonb_build_object(
  'profile_id', (SELECT profile_id FROM caller),
  'workspace_ids', COALESCE((SELECT jsonb_agg(s.id) FROM scope s), '[]'::jsonb),
  'sources', COALESCE(
    (SELECT jsonb_object_agg(g.kind, g.rows)
     FROM (
       SELECT bk.kind, jsonb_agg(bk.j) AS rows
       FROM bundle_kept bk
       GROUP BY bk.kind
     ) g),
    '{}'::jsonb),
  'workspaces', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('id', w.id, 'task_prefix', w.task_prefix))
     FROM public.workspaces w
     WHERE w.id IN (SELECT id FROM scope)),
    '[]'::jsonb),
  'truncated', (
    SELECT (SELECT count(*) FROM bundle_rows) > (SELECT count(*) FROM bundle_kept)),
  'truncated_count', (
    (SELECT count(*) FROM bundle_rows) - (SELECT count(*) FROM bundle_kept))
);
$fn$;

COMMENT ON FUNCTION public.get_attention_bundle(bigint, uuid[]) IS
  'Шаг 2 техплана нагрузки: очередь «Требует внимания» (attention/queue) — 9 источников (включая stopped из stopped_tasks), задачи по id, префиксы досок и attention_item_state. Профиль резолвится внутри по p_telegram_id; p_workspace_ids NULL = все мои доски.';

REVOKE ALL ON FUNCTION public.get_attention_bundle(bigint, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_attention_bundle(bigint, uuid[]) TO service_role;
