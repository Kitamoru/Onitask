-- Migration 174: консолидация чтений доски в четыре RPC-функции (шаг 2 техплана нагрузки).
--
-- Назначение: заменить 12–19 сетевых кругов роутов чтения на 1–2 вызова
-- серверной функции, которая собирает те же данные одним оператором.
--
-- Связь с планом: docs/audit/load-implementation-plan.md
--   §5 шаг 2 (подпункты 2.1–2.4) и §5 шаг 3 (профиль резолвится внутри функции).
--
-- Правила, общие для всех четырёх функций:
--   * Профиль резолвится ВНУТРИ по p_telegram_id — из проверенной подписи
--     Telegram (HMAC бота). profile_id из тела запроса не принимается вообще,
--     подделать вызывающего нельзя.
--   * Membership считается ВНУТРИ по public.workers
--     (source_id = профиль AND is_active = true).
--   * p_workspace_ids = NULL означает «все мои доски». Если список задан, он
--     пересекается с membership, чужие доски отбрасываются молча.
--   * Ответ возвращает workspace_ids — роуту не нужен отдельный membership-запрос.
--
-- Формы данных совпадают с тем, что сегодня отдаёт роут: те же имена полей и
-- те же массивы. Сборка ответа и buildFlowMetrics остаются в TypeScript.
--
-- Предел ответа: jsonb-ответ функции не должен пересекать лимит ответа
-- серверной функции (~4,5 МБ — величина ДОП., не измерена). Поэтому в каждой
-- функции задан явный бюджет ответа: строки режутся по накопленному размеру
-- в байтах, а в ответе остаются признаки truncated / truncated_count.
--
-- Бюджет ответа (константа, консервативная величина):
--   4 МБ на весь ответ функции. Величина взята с запасом относительно
--   ~4,5 МБ (ДОП., не измерено) и намеренно меньше лимита: лучше отдать
--   доску с обрезанным хвостом, чем не отдать доску вовсе.
--   Размер меряется по JSON-тексту ответа (pg_column_size(jsonb::text)),
--   а не по самому jsonb: jsonb в Postgres сжимается (TOAST), и его
--   pg_column_size занижает реальный размер по проводу.

-- ────────────────────────────────────────────────────────────────────────────
-- 1. get_workspace_core — потребитель: my-data (доска: задачи и окружение)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_workspace_core(
  p_telegram_id bigint,
  p_workspace_ids uuid[] DEFAULT NULL,
  p_metrics_workspace_id uuid DEFAULT NULL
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
  -- Профиль по проверенному telegram_id: index scan, без сетевого круга.
  SELECT p.id AS profile_id
  FROM public.profiles p
  WHERE p.telegram_id = p_telegram_id
),
membership_workers AS (
  -- Активное участие вызывающего: единственный барьер изоляции (service_role
  -- обходит RLS, поэтому membership внутри функции — обязателен).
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
  -- NULL = «все мои доски», заданный список пересекается с membership.
  SELECT DISTINCT s.id
  FROM (
    SELECT m.id FROM membership m WHERE p_workspace_ids IS NULL
    UNION ALL
    SELECT unnest(p_workspace_ids)
  ) s
  WHERE s.id IN (SELECT id FROM membership)
),
metrics_ws AS (
  -- Доска метрик: запрошенная, если она моя, иначе первая доска membership.
  SELECT (
    SELECT CASE
      WHEN p_metrics_workspace_id IN (SELECT id FROM membership)
        THEN p_metrics_workspace_id
      ELSE (
        SELECT mw.workspace_id
        FROM membership_workers mw
        WHERE mw.workspace_id IS NOT NULL
        LIMIT 1
      )
    END
  ) AS id
),
waiting AS (
  SELECT DISTINCT w.task_id
  FROM public.waiting_agent_tasks w
  WHERE w.workspace_id IN (SELECT id FROM scope)
),
task_rows AS (
  SELECT
    t.id,
    t.workspace_id,
    t.task_number,
    jsonb_build_object(
      'id', t.id,
      'workspace_id', t.workspace_id,
      'task_number', t.task_number,
      'title', t.title,
      'description', t.description,
      'tags', t.tags,
      'column', t."column",
      'priority', t.priority,
      'deadline', t.deadline,
      'deadline_urgency', t.deadline_urgency,
      'is_inbox', t.is_inbox,
      'is_blocked', t.is_blocked,
      'needs_human', t.needs_human,
      'escalation_reason', t.escalation_reason,
      'assigned_to', t.assigned_to,
      'reviewer_id', t.reviewer_id,
      'handoff_to', t.handoff_to,
      'handoff_notes', t.handoff_notes,
      'sprint_id', t.sprint_id,
      'cognitive_weight', t.cognitive_weight,
      'raw_input', t.raw_input,
      'clarity_score', t.clarity_score,
      'complexity', t.complexity,
      'enrichment_strategy', t.enrichment_strategy,
      'version', t.version,
      'moved_to_column_at', t.moved_to_column_at,
      'position', t.position,
      'source', t.source,
      'metadata', t.metadata,
      'created_at', t.created_at,
      'updated_at', t.updated_at,
      'created_by', t.created_by,
      'parent_task_id', t.parent_task_id,
      'subtask_index', t.subtask_index,
      -- Производные поля: раньше роут добирал их отдельными запросами.
      'story_points', e.story_points,
      'waits_for_agent', (wa.task_id IS NOT NULL),
      'parent_task_number', pt.task_number,
      'workspace_prefix', COALESCE(wsp.task_prefix, 'TASK'),
      'workspace_name', COALESCE(wsp.name, wsp.task_prefix, 'TASK'),
      'created_by_name', cb.display_name,
      'assigned_to_name', ab.display_name
    ) AS j
  FROM public.tasks t
  LEFT JOIN public.task_enrichments e ON e.task_id = t.id
  LEFT JOIN public.workspaces wsp ON wsp.id = t.workspace_id
  LEFT JOIN public.tasks pt ON pt.id = t.parent_task_id
  LEFT JOIN public.workers cb ON cb.id = t.created_by
  LEFT JOIN public.workers ab ON ab.id = t.assigned_to
  LEFT JOIN waiting wa ON wa.task_id = t.id
  WHERE t.workspace_id IN (SELECT id FROM scope)
),
task_sized AS (
  SELECT tr.id, tr.workspace_id, tr.task_number, tr.j,
         pg_column_size(tr.j::text) AS bytes
  FROM task_rows tr
),
task_cum AS (
  SELECT ts.*,
         SUM(ts.bytes) OVER (
           ORDER BY ts.workspace_id, ts.task_number NULLS LAST, ts.id
         ) AS cum_bytes
  FROM task_sized ts
),
task_kept AS (
  SELECT tc.id, tc.j
  FROM task_cum tc
  WHERE tc.cum_bytes <= (SELECT max_bytes FROM budget)
),
enrichment_rows AS (
  SELECT e.task_id, e.story_points
  FROM public.task_enrichments e
  WHERE e.workspace_id IN (SELECT id FROM scope)
),
rework_rows AS (
  SELECT h.task_id, h.from_column, h.to_column, h.moved_at
  FROM public.task_column_history h
  JOIN public.tasks t ON t.id = h.task_id
  WHERE t.workspace_id IN (SELECT id FROM scope)
    AND h.from_column = 'review'
    AND h.to_column = 'in_progress'
),
human_source_ids AS (
  SELECT DISTINCT (w.source_id)::uuid AS profile_id
  FROM public.workers w
  WHERE w.workspace_id IN (SELECT id FROM membership)
    AND w.is_active = true
    AND w.type = 'human'
    AND w.source_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
),
status_rows AS (
  SELECT p.id, p.status
  FROM public.profiles p
  WHERE p.id IN (SELECT profile_id FROM human_source_ids)
)
SELECT jsonb_build_object(
  'profile_id', (SELECT profile_id FROM caller),
  'workspace_ids', COALESCE((SELECT jsonb_agg(s.id) FROM scope s), '[]'::jsonb),
  'membership_workspace_ids', COALESCE((SELECT jsonb_agg(m.id) FROM membership m), '[]'::jsonb),
  'metrics_workspace_id', (SELECT id FROM metrics_ws),
  'user_workers', COALESCE(
    (SELECT jsonb_agg(to_jsonb(mw)) FROM membership_workers mw), '[]'::jsonb),
  'workers', COALESCE(
    (SELECT jsonb_agg(to_jsonb(w))
     FROM public.workers w
     WHERE w.workspace_id IN (SELECT id FROM membership)
       AND w.is_active = true),
    '[]'::jsonb),
  'workspaces', COALESCE(
    (SELECT jsonb_agg(to_jsonb(wsp))
     FROM public.workspaces wsp
     WHERE wsp.id IN (SELECT id FROM membership)),
    '[]'::jsonb),
  'sprints', COALESCE(
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.created_at DESC)
     FROM public.sprints s
     WHERE s.workspace_id IN (SELECT id FROM scope)
       AND s.status IN ('active', 'planning')),
    '[]'::jsonb),
  'settings', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', st.workspace_id,
        'story_points_config', st.story_points_config,
        'flow_config', st.flow_config,
        'enable_cognitive_budget', st.enable_cognitive_budget,
        'velocity_window_days', st.velocity_window_days))
     FROM public.workspace_settings st
     WHERE st.workspace_id IN (SELECT id FROM membership)),
    '[]'::jsonb),
  'statuses', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('id', sr.id, 'status', sr.status))
     FROM status_rows sr),
    '[]'::jsonb),
  'tasks', COALESCE(
    (SELECT jsonb_agg(tk.j ORDER BY tk.id) FROM task_kept tk), '[]'::jsonb),
  'enrichments', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('task_id', er.task_id, 'story_points', er.story_points))
     FROM enrichment_rows er),
    '[]'::jsonb),
  'rework', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'task_id', rr.task_id, 'from_column', rr.from_column,
        'to_column', rr.to_column, 'moved_at', rr.moved_at))
     FROM rework_rows rr),
    '[]'::jsonb),
  'waiting_agent_task_ids', COALESCE(
    (SELECT jsonb_agg(w.task_id) FROM waiting w), '[]'::jsonb),
  'truncated', (
    SELECT (SELECT count(*) FROM task_rows) > (SELECT count(*) FROM task_kept)),
  'truncated_count', (
    (SELECT count(*) FROM task_rows) - (SELECT count(*) FROM task_kept))
);
$fn$;

COMMENT ON FUNCTION public.get_workspace_core(bigint, uuid[], uuid) IS
  'Шаг 2 техплана нагрузки: доска (my-data) — задачи, воркеры, доски, спринты, настройки, rework, статусы людей. Профиль резолвится внутри по p_telegram_id; p_workspace_ids NULL = все мои доски. Список задач ограничен бюджетом ответа (truncated/truncated_count).';

-- ────────────────────────────────────────────────────────────────────────────
-- 2. get_workspace_metrics — потребитель: my-data (метрики потока)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_workspace_metrics(
  p_telegram_id bigint,
  p_workspace_id uuid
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
metrics_ws AS (
  -- NULL = первая доска membership; чужая доска → тоже первая моя.
  SELECT (
    SELECT CASE
      WHEN p_workspace_id IN (SELECT id FROM membership)
        THEN p_workspace_id
      ELSE (
        SELECT mw.workspace_id
        FROM membership_workers mw
        WHERE mw.workspace_id IS NOT NULL
        LIMIT 1
      )
    END
  ) AS id
),
metric_rows AS (
  -- Порядок приоритетов = порядок усечения: первыми под нож идут самые
  -- шумные наборы, служебные (attention_risk) переживают последними.
  SELECT 1 AS prio, 'escalations' AS kind, v.id::text AS row_key,
         jsonb_build_object(
           'id', v.id, 'title', v.title, 'escalation_reason', v.escalation_reason,
           'workspace_id', v.workspace_id, 'assigned_agent', v.assigned_agent,
           'hours_pending', v.hours_pending) AS j
  FROM public.pending_escalations v
  WHERE v.workspace_id = (SELECT id FROM metrics_ws)
  UNION ALL
  SELECT 2, 'stuck', v.id::text,
         jsonb_build_object(
           'id', v.id, 'title', v.title, 'column', v."column",
           'assigned_to', v.assigned_to, 'assignee_name', v.assignee_name,
           'hours_stuck', v.hours_stuck, 'workspace_id', v.workspace_id)
  FROM public.stuck_tasks v
  WHERE v.workspace_id = (SELECT id FROM metrics_ws)
  UNION ALL
  SELECT 3, 'orphan', v.id::text,
         jsonb_build_object(
           'id', v.id, 'title', v.title, 'column', v."column",
           'assigned_to', v.assigned_to, 'assignee_name', v.assignee_name,
           'hours_blocked', v.hours_blocked, 'workspace_id', v.workspace_id)
  FROM public.orphan_blockers v
  WHERE v.workspace_id = (SELECT id FROM metrics_ws)
  UNION ALL
  SELECT 4, 'waiting_agent', v.task_id::text,
         jsonb_build_object('task_id', v.task_id)
  FROM public.waiting_agent_tasks v
  WHERE v.workspace_id = (SELECT id FROM metrics_ws)
  UNION ALL
  SELECT 5, 'review_backlog', v.reviewer_id::text || ':' || v.workspace_id::text,
         jsonb_build_object(
           'reviewer_id', v.reviewer_id, 'reviewer_name', v.reviewer_name,
           'review_count', v.review_count, 'workspace_id', v.workspace_id)
  FROM public.review_backlog v
  WHERE v.workspace_id = (SELECT id FROM metrics_ws)
  UNION ALL
  SELECT 6, 'attention_risk', v.worker_id::text,
         jsonb_build_object(
           'worker_id', v.worker_id, 'attention_risk_score', v.attention_risk_score,
           'risk_level', v.risk_level)
  FROM public.attention_risk_pulse v
  WHERE v.workspace_id = (SELECT id FROM metrics_ws)
),
metric_sized AS (
  SELECT mr.prio, mr.kind, mr.row_key, mr.j,
         pg_column_size(mr.j::text) AS bytes
  FROM metric_rows mr
),
metric_cum AS (
  SELECT ms.*,
         SUM(ms.bytes) OVER (ORDER BY ms.prio, ms.row_key) AS cum_bytes
  FROM metric_sized ms
),
metric_kept AS (
  SELECT mc.kind, mc.j
  FROM metric_cum mc
  WHERE mc.cum_bytes <= (SELECT max_bytes FROM budget)
)
SELECT jsonb_build_object(
  'profile_id', (SELECT profile_id FROM caller),
  'metrics_workspace_id', (SELECT id FROM metrics_ws),
  'sources', COALESCE(
    (SELECT jsonb_object_agg(g.kind, g.rows)
     FROM (
       SELECT mk.kind, jsonb_agg(mk.j) AS rows
       FROM metric_kept mk
       GROUP BY mk.kind
     ) g),
    '{}'::jsonb),
  'truncated', (
    SELECT (SELECT count(*) FROM metric_rows) > (SELECT count(*) FROM metric_kept)),
  'truncated_count', (
    (SELECT count(*) FROM metric_rows) - (SELECT count(*) FROM metric_kept))
);
$fn$;

COMMENT ON FUNCTION public.get_workspace_metrics(bigint, uuid) IS
  'Шаг 2 техплана нагрузки: метрики потока одной доски для my-data (attention_risk, review_backlog, stuck, orphan, escalations, waiting_agent). Профиль резолвится внутри по p_telegram_id; p_workspace_id NULL = первая доска membership.';

-- ────────────────────────────────────────────────────────────────────────────
-- 3. get_board_counts_bundle — потребитель: board-counts
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_board_counts_bundle(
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
task_rows AS (
  SELECT
    t.id,
    t.workspace_id,
    jsonb_build_object(
      'workspace_id', t.workspace_id,
      'column', t."column",
      'assigned_to', t.assigned_to,
      'reviewer_id', t.reviewer_id,
      'cognitive_weight', t.cognitive_weight,
      'is_inbox', t.is_inbox
    ) AS j
  FROM public.tasks t
  WHERE t.workspace_id IN (SELECT id FROM scope)
),
task_sized AS (
  SELECT tr.id, tr.workspace_id, tr.j, pg_column_size(tr.j::text) AS bytes
  FROM task_rows tr
),
task_cum AS (
  SELECT ts.*,
         SUM(ts.bytes) OVER (ORDER BY ts.workspace_id, ts.id) AS cum_bytes
  FROM task_sized ts
),
task_kept AS (
  SELECT tc.id, tc.j
  FROM task_cum tc
  WHERE tc.cum_bytes <= (SELECT max_bytes FROM budget)
)
SELECT jsonb_build_object(
  'profile_id', (SELECT profile_id FROM caller),
  'workspace_ids', COALESCE((SELECT jsonb_agg(s.id) FROM scope s), '[]'::jsonb),
  'tasks', COALESCE(
    (SELECT jsonb_agg(tk.j ORDER BY tk.id) FROM task_kept tk), '[]'::jsonb),
  'members', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'id', w.id, 'workspace_id', w.workspace_id,
        'type', w.type, 'display_name', w.display_name))
     FROM public.workers w
     WHERE w.workspace_id IN (SELECT id FROM scope)
       AND w.is_active = true),
    '[]'::jsonb),
  'sprints', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', s.workspace_id, 'name', s.name, 'goal', s.goal,
        'status', s.status, 'start_date', s.start_date, 'end_date', s.end_date)
        ORDER BY s.created_at DESC)
     FROM public.sprints s
     WHERE s.workspace_id IN (SELECT id FROM scope)
       AND s.status IN ('active', 'planning')),
    '[]'::jsonb),
  'settings', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', st.workspace_id,
        'enable_cognitive_budget', st.enable_cognitive_budget))
     FROM public.workspace_settings st
     WHERE st.workspace_id IN (SELECT id FROM scope)),
    '[]'::jsonb),
  'review_backlog', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', v.workspace_id, 'reviewer_id', v.reviewer_id,
        'review_count', v.review_count))
     FROM public.review_backlog v
     WHERE v.workspace_id IN (SELECT id FROM scope)),
    '[]'::jsonb),
  'stuck', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', v.workspace_id, 'id', v.id, 'title', v.title,
        'assigned_to', v.assigned_to))
     FROM public.stuck_tasks v
     WHERE v.workspace_id IN (SELECT id FROM scope)),
    '[]'::jsonb),
  'orphan', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', v.workspace_id, 'id', v.id, 'title', v.title,
        'hours_blocked', v.hours_blocked))
     FROM public.orphan_blockers v
     WHERE v.workspace_id IN (SELECT id FROM scope)),
    '[]'::jsonb),
  'escalations', COALESCE(
    (SELECT jsonb_agg(jsonb_build_object(
        'workspace_id', v.workspace_id, 'id', v.id, 'title', v.title,
        'escalation_reason', v.escalation_reason))
     FROM public.pending_escalations v
     WHERE v.workspace_id IN (SELECT id FROM scope)),
    '[]'::jsonb),
  'truncated', (
    SELECT (SELECT count(*) FROM task_rows) > (SELECT count(*) FROM task_kept)),
  'truncated_count', (
    (SELECT count(*) FROM task_rows) - (SELECT count(*) FROM task_kept))
);
$fn$;

COMMENT ON FUNCTION public.get_board_counts_bundle(bigint, uuid[]) IS
  'Шаг 2 техплана нагрузки: агрегаты «Стола» (board-counts) — узкие задачи, участники, спринты, настройки и risk-вьюхи. Профиль резолвится внутри по p_telegram_id; p_workspace_ids NULL = все мои доски. Список задач ограничен бюджетом ответа.';

-- ────────────────────────────────────────────────────────────────────────────
-- 4. get_attention_bundle — потребитель: attention/queue
-- ────────────────────────────────────────────────────────────────────────────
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
  SELECT 5, 'waiting_agent', v.task_id::text,
         jsonb_build_object(
           'task_id', v.task_id, 'workspace_id', v.workspace_id, 'title', v.title,
           'agent_name', v.agent_name, 'waiting_since', v.waiting_since,
           'connector_paused', v.connector_paused)
  FROM waiting_rows v
  UNION ALL
  SELECT 6, 'failed', v.id::text,
         jsonb_build_object(
           'id', v.id, 'task_id', v.task_id, 'workspace_id', v.workspace_id,
           'error_code', v.error_code, 'error_text', v.error_text,
           'finished_at', v.finished_at)
  FROM failed_rows v
  UNION ALL
  SELECT 7, 'overload', v.id::text,
         jsonb_build_object(
           'id', v.id, 'display_name', v.display_name, 'workspace_id', v.workspace_id,
           'total_load', v.total_load, 'threshold', v.threshold)
  FROM overload_rows v
  UNION ALL
  SELECT 8, 'state', v.workspace_id::text || ':' || v.item_kind || ':' || v.item_ref::text,
         jsonb_build_object(
           'workspace_id', v.workspace_id, 'item_kind', v.item_kind,
           'item_ref', v.item_ref, 'processed_at', v.processed_at,
           'snoozed_until', v.snoozed_until)
  FROM state_rows v
  UNION ALL
  SELECT 9, 'workers', v.id::text,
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
  'Шаг 2 техплана нагрузки: очередь «Требует внимания» (attention/queue) — 8 источников, задачи по id, префиксы досок и attention_item_state. Профиль резолвится внутри по p_telegram_id; p_workspace_ids NULL = все мои доски.';

-- ────────────────────────────────────────────────────────────────────────────
-- Права: функции читают чужие доски по service_role, поэтому membership
-- внутри функции — единственный барьер изоляции. Выполнение — только
-- серверному ключу (образец: 097_task_block_relations_ui.sql).
-- ────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.get_workspace_core(bigint, uuid[], uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_workspace_metrics(bigint, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_board_counts_bundle(bigint, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_attention_bundle(bigint, uuid[]) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_workspace_core(bigint, uuid[], uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_workspace_metrics(bigint, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_board_counts_bundle(bigint, uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_attention_bundle(bigint, uuid[]) TO service_role;
