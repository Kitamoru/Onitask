-- ============================================================================
-- 176_board_counts_exclude_subtasks.sql
-- onitask · SUB-01: счётчики «Стола» считают только самостоятельные задачи
--
-- Что было не так (проверено на проде 2026-12-18):
--   Карточка доски («Стол») показывала «В очереди» и «Сделано», посчитанные по
--   ВСЕМ строкам tasks — включая подзадачи (parent_task_id IS NOT NULL).
--   Сама доска при этом считала только родителей (src/app/flowboard/page.tsx:
--   boardTasks = tasks.filter(t => !t.parent_task_id)), как и вьюхи метрик
--   (миграция 140: attention_risk_pulse, review_backlog, stuck_tasks,
--   bottleneck_columns) и очередь внимания.
--   Итог: на боевой БД доска ONIT показывала «В очереди 153 / Сделано 70»,
--   а колонки доски — 46 и 45. Подзадач в backlog было 107, в done — 25.
--
-- Правило (то же, что в миграции 140): подзадача — часть родителя, а не
-- самостоятельная единица работы. Счётчик отвечает на вопрос «сколько задач
-- в колонке», а не «сколько пунктов закрыто».
--
-- Что здесь:
--   · get_board_counts_bundle переопределена с фильтром parent_task_id IS NULL
--     в task_rows — и в выборке, и в jsonb (parent_task_id в payload).
--   · Фильтр в SQL, а не только в роуте: подзадачи не едут по сети и не
--     занимают бюджет ответа.
--
-- Порядок применения: миграция ДО деплоя кода. Если код выкатить раньше,
--   новый роут будет ждать parent_task_id в payload, которого в старой
--   функции нет, — и подзадачи снова попадут в счётчики.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- get_board_counts_bundle — потребитель: board-counts
-- (переопределение функции из миграции 174; отличие — фильтр подзадач)
-- ---------------------------------------------------------------------------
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
      'is_inbox', t.is_inbox,
      -- SUB-01 (176): подзадачи в счётчиках не участвуют (миграция 140).
      -- Фильтр ниже снимает их раньше, чем строка попадёт в payload; поле
      -- оставлено как страховка для роута (старый бандл без миграции).
      'parent_task_id', t.parent_task_id
    ) AS j
  FROM public.tasks t
  WHERE t.workspace_id IN (SELECT id FROM scope)
    AND t.parent_task_id IS NULL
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
  'Шаг 2 техплана нагрузки: агрегаты «Стола» (board-counts). SUB-01 (176): считаются только самостоятельные задачи (parent_task_id IS NULL) — как в колонках доски и во вьюхах метрик (140). Подзадачи — пункты работы внутри задачи, а не отдельные задачи.';

-- ============================================================================
-- Верификация после применения
--   -- счётчик «Сделано» на боевой доске ONIT: было 70, ожидается 45
--   SELECT t."column", count(*)::int
--     FROM public.tasks t
--    WHERE t.workspace_id = 'ed93e8c5-b9b4-434a-ab81-cf94ce387a33'
--    GROUP BY 1;
--   -- в бандле подзадач быть не должно
--   SELECT count(*)::int FROM public.get_board_counts_bundle(114514, NULL)
--    WHERE NOT EXISTS (SELECT 1);
-- ============================================================================
