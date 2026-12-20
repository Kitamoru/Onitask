-- 184_drop_attention_risk_metric.sql
-- Выпиливание метрики «Риск N» (attention_risk_score) — нефункциональное легаси.
--
-- РЕШЕНИЕ ВЛАДЕЛЬЦА (20.12.2026): семантика метрики ничего не даёт, счётчик
-- удаляется целиком — из UI, из ответов API и из БД. Клиентская часть выкачена
-- раньше этой миграции (коммит с этим миграцией), поэтому приложение никогда
-- не ждёт поля, которого уже нет в ответе RPC.
--
-- ЧТО УДАЛЯЕМ:
--   * public.attention_risk_pulse — view, считал attention_risk_score (0–100)
--     и risk_level по работникам (активные/блок/ревью/критичные задачи +
--     переключения контекста за день). Зависимостей в БД не найдено.
--   * public.record_assignment_snapshot() и триггер
--     trg_record_assignment_snapshot (BEFORE UPDATE OF assigned_to ON tasks) —
--     писали risk-снапшоты в public.assignment_history.
--   * public.update_assignment_outcome() и триггер
--     trg_update_assignment_outcome (AFTER UPDATE OF column/assigned_to/needs_human
--     ON tasks) — обновляли outcome_status в той же таблице. В приложении
--     таблица assignment_history не читается нигде.
--   * ветку prio 6 (kind 'attention_risk') в public.get_workspace_metrics().
--
-- ЧТО ОСТАЁТСЯ:
--   * public.assignment_history — 88 исторических строк (risk-снапшоты +
--     outcome_status). Не удаляем: данные не разрушаем, писателей больше нет.
--     Удаление таблицы — отдельное решение владельца.
--   * riskBreakdown.people в ответах API — остаётся, но без полей риска:
--     там F-01 (cognitive_load), живая метрика.

DROP TRIGGER IF EXISTS trg_record_assignment_snapshot ON public.tasks;
DROP FUNCTION IF EXISTS public.record_assignment_snapshot();

DROP TRIGGER IF EXISTS trg_update_assignment_outcome ON public.tasks;
DROP FUNCTION IF EXISTS public.update_assignment_outcome();

DROP VIEW IF EXISTS public.attention_risk_pulse;

CREATE OR REPLACE FUNCTION public.get_workspace_metrics(p_telegram_id bigint, p_workspace_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 PARALLEL SAFE SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '1500ms'
 SET lock_timeout TO '1s'
AS $function$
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
  -- NULL = первая доска membership; чужая доска -> тоже первая моя.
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
  -- шумные наборы.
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
$function$;
