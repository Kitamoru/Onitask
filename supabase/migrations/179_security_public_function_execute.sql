-- 179_security_public_function_execute.sql
--
-- Закрывает остаточный долг безопасности, найденный после выкатки 177+178:
--   1) функции public без явного search_path (advisor WARN function_search_path_mutable);
--   2) функции public с EXECUTE у PUBLIC, достижимые ролью anon.
--
-- ФАКТ (боевая БД, 2026-12-19, только чтение):
--   * 112 функций в public; 63 SECURITY DEFINER; все 63 уже с явным search_path.
--   * 45 функций достижимы ролью anon: 39 с PUBLIC-EXECUTE и ещё 6 (gc_*)
--     с явным грантом anon=X в ACL без PUBLIC.
--   * Все 45 — SECURITY INVOKER: единственный механизм обхода RLS закрыт
--     миграцией 177 (sd_anon_exec=0, sd_auth_exec=0).
--   * В браузерном коде (src/, src/components, src/contexts) нет вызовов .rpc();
--     все вызовы идут с service_role (lib/supabase.ts, src/lib/bot/**, edge functions).
--   * Браузерный клиент (src/lib/supabase/client.ts) используется только для Realtime.
--
-- ЧТО ДЕЛАЕТ МИГРАЦИЯ:
--   1) ALTER FUNCTION ... SET search_path — явный путь для всех 45 anon-доступных
--      функций. pg_temp идёт последним: pg_temp ищется неявно первым, если его
--      не указать явно. Для функций с оператором <=> (match_tasks, match_agent_memory,
--      match_doc_chunks) в путь добавляется extensions — оператор vector живёт там.
--   2) REVOKE EXECUTE ... FROM PUBLIC, anon — закрывает и PUBLIC-грант, и явный
--      грант anon у шести gc_* функций.
--   3) REVOKE EXECUTE ... FROM authenticated — кроме двух функций, вызываемых
--      из тел триггеров, которые срабатывают от роли вызывающего:
--        * task_full_id       — вызывается из 9 trigger-функций на tasks;
--        * send_alert_immediate — вызывается из notify_handoff_chain (триггер
--          на agent_events).
--      Триггеры на tasks срабатывают и под ролью authenticated (RLS-политики
--      members_can_insert_tasks / members_can_update_own_tasks), поэтому EXECUTE
--      у authenticated у этих двух функций остаётся. Их отзыв — риск поломки
--      записи задач.
--   4) GRANT EXECUTE ... TO service_role для всех 45 — серверный код, бот и
--      edge functions работают именно с этим ключом.
--
-- ЧТО НЕ ДЕЛАЕТ (осознанно):
--   * 66 функций public без EXECUTE у anon/authenticated (только postgres и
--     service_role) не трогаются — там отзывать нечего.
--   * get_task_feed остаётся у authenticated: вызывается из
--     src/app/api/tasks/[id]/comments/route.ts.
--   * Функции вне public (extensions, storage, realtime, net, cron, auth) не
--     трогаются: PostgREST их не отдаёт (404 PGRST202 на все вызовы).
--
-- ИДЕМПОТЕНТНОСТЬ: ALTER FUNCTION ... SET и REVOKE/GRANT повторяемы.
--
-- ПРОВЕРЕНО на боевой БД в откатываемой транзакции (ROLLBACK): все 45 ALTER +
-- REVOKE применяются без ошибок; vector_index_health(), document_duplicate_report(),
-- match_tasks(), match_agent_memory(), match_doc_chunks(), assert_vector_index_health(),
-- find_task_by_full_id(), task_full_id(), get_task_subgraph(), ops_error() вызываются
-- успешно после применения.

BEGIN;

-- -----------------------------------------------------------------------------
-- Часть 1. Явный search_path для всех 45 anon-доступных функций public.
-- -----------------------------------------------------------------------------
ALTER FUNCTION public.assert_vector_index_health() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.assign_task_number() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.bump_task_version() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.cascade_unblock() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.document_duplicate_report() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.enqueue_duplicate_check() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.find_duplicate_tasks(p_task_id uuid, p_title text, p_workspace_id uuid, p_threshold double precision) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.find_task_by_full_id(p_full_id text) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.gc_bot_review_fix_pending(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.gc_consolidation_errors(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.gc_enrichment_queue_failed(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.gc_ops_history(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.gc_task_events(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.gc_telegram_message_queue(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.get_task_subgraph(p_task_id uuid, p_workspace_id uuid) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.init_task_counter() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.invalidate_task_embedding() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.match_agent_memory(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) SET search_path TO 'public', 'extensions', 'pg_temp';
ALTER FUNCTION public.match_doc_chunks(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) SET search_path TO 'public', 'extensions', 'pg_temp';
ALTER FUNCTION public.match_tasks(query_embedding vector, match_count integer, min_similarity double precision, exclude_task_id uuid, p_workspace_id uuid) SET search_path TO 'public', 'extensions', 'pg_temp';
ALTER FUNCTION public.merge_subtask_on_done() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.notify_handoff_chain() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.notify_task_assignment() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.notify_task_done() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.notify_task_review() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.notify_task_started() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.notify_worker_added() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.ops_error(p_code text, p_message text, p_details jsonb) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.ops_publisher_tick(p_batch integer) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.persist_result_on_done() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.prevent_task_prefix_update() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.record_assignment_snapshot() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.record_task_column_move() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.review_state_check() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.send_alert_immediate(p_workspace_id uuid, p_alert_type text, p_task_id uuid, p_text text) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.skip_subtask_review_comment() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.task_full_id(p_task_id uuid) SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.trg_dispatch_outbox_on_assign() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.trg_tasks_human_override_claim() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.trigger_escalation_alert() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.trigger_resolution_notify() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.update_assignment_outcome() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.update_updated_at_column() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.validate_calendar_times() SET search_path TO 'public', 'pg_temp';
ALTER FUNCTION public.vector_index_health() SET search_path TO 'public', 'pg_temp';

-- -----------------------------------------------------------------------------
-- Часть 2. Отзыв EXECUTE у anon/authenticated, выдача service_role.
-- -----------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.assert_vector_index_health() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.assert_vector_index_health() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.assert_vector_index_health() TO service_role;
REVOKE EXECUTE ON FUNCTION public.assign_task_number() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.assign_task_number() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.assign_task_number() TO service_role;
REVOKE EXECUTE ON FUNCTION public.bump_task_version() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.bump_task_version() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.bump_task_version() TO service_role;
REVOKE EXECUTE ON FUNCTION public.cascade_unblock() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.cascade_unblock() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.cascade_unblock() TO service_role;
REVOKE EXECUTE ON FUNCTION public.document_duplicate_report() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.document_duplicate_report() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.document_duplicate_report() TO service_role;
REVOKE EXECUTE ON FUNCTION public.enqueue_duplicate_check() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.enqueue_duplicate_check() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_duplicate_check() TO service_role;
REVOKE EXECUTE ON FUNCTION public.find_duplicate_tasks(p_task_id uuid, p_title text, p_workspace_id uuid, p_threshold double precision) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.find_duplicate_tasks(p_task_id uuid, p_title text, p_workspace_id uuid, p_threshold double precision) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.find_duplicate_tasks(p_task_id uuid, p_title text, p_workspace_id uuid, p_threshold double precision) TO service_role;
REVOKE EXECUTE ON FUNCTION public.find_task_by_full_id(p_full_id text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.find_task_by_full_id(p_full_id text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.find_task_by_full_id(p_full_id text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.gc_bot_review_fix_pending(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.gc_bot_review_fix_pending(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_bot_review_fix_pending(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.gc_consolidation_errors(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.gc_consolidation_errors(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_consolidation_errors(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.gc_enrichment_queue_failed(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.gc_enrichment_queue_failed(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_enrichment_queue_failed(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.gc_ops_history(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.gc_ops_history(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_ops_history(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.gc_task_events(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.gc_task_events(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_task_events(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.gc_telegram_message_queue(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.gc_telegram_message_queue(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.gc_telegram_message_queue(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.get_task_subgraph(p_task_id uuid, p_workspace_id uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_task_subgraph(p_task_id uuid, p_workspace_id uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_task_subgraph(p_task_id uuid, p_workspace_id uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.init_task_counter() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.init_task_counter() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.init_task_counter() TO service_role;
REVOKE EXECUTE ON FUNCTION public.invalidate_task_embedding() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.invalidate_task_embedding() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.invalidate_task_embedding() TO service_role;
REVOKE EXECUTE ON FUNCTION public.match_agent_memory(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.match_agent_memory(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.match_agent_memory(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.match_doc_chunks(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.match_doc_chunks(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.match_doc_chunks(query_embedding vector, match_count integer, min_similarity double precision, p_workspace_id uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.match_tasks(query_embedding vector, match_count integer, min_similarity double precision, exclude_task_id uuid, p_workspace_id uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.match_tasks(query_embedding vector, match_count integer, min_similarity double precision, exclude_task_id uuid, p_workspace_id uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.match_tasks(query_embedding vector, match_count integer, min_similarity double precision, exclude_task_id uuid, p_workspace_id uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.merge_subtask_on_done() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.merge_subtask_on_done() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.merge_subtask_on_done() TO service_role;
REVOKE EXECUTE ON FUNCTION public.notify_handoff_chain() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.notify_handoff_chain() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.notify_handoff_chain() TO service_role;
REVOKE EXECUTE ON FUNCTION public.notify_task_assignment() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.notify_task_assignment() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.notify_task_assignment() TO service_role;
REVOKE EXECUTE ON FUNCTION public.notify_task_done() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.notify_task_done() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.notify_task_done() TO service_role;
REVOKE EXECUTE ON FUNCTION public.notify_task_review() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.notify_task_review() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.notify_task_review() TO service_role;
REVOKE EXECUTE ON FUNCTION public.notify_task_started() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.notify_task_started() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.notify_task_started() TO service_role;
REVOKE EXECUTE ON FUNCTION public.notify_worker_added() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.notify_worker_added() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.notify_worker_added() TO service_role;
REVOKE EXECUTE ON FUNCTION public.ops_error(p_code text, p_message text, p_details jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.ops_error(p_code text, p_message text, p_details jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.ops_error(p_code text, p_message text, p_details jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION public.ops_publisher_tick(p_batch integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.ops_publisher_tick(p_batch integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.ops_publisher_tick(p_batch integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.persist_result_on_done() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.persist_result_on_done() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.persist_result_on_done() TO service_role;
REVOKE EXECUTE ON FUNCTION public.prevent_task_prefix_update() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.prevent_task_prefix_update() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.prevent_task_prefix_update() TO service_role;
REVOKE EXECUTE ON FUNCTION public.record_assignment_snapshot() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.record_assignment_snapshot() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.record_assignment_snapshot() TO service_role;
REVOKE EXECUTE ON FUNCTION public.record_task_column_move() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.record_task_column_move() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.record_task_column_move() TO service_role;
REVOKE EXECUTE ON FUNCTION public.review_state_check() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.review_state_check() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.review_state_check() TO service_role;
REVOKE EXECUTE ON FUNCTION public.send_alert_immediate(p_workspace_id uuid, p_alert_type text, p_task_id uuid, p_text text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_alert_immediate(p_workspace_id uuid, p_alert_type text, p_task_id uuid, p_text text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.skip_subtask_review_comment() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.skip_subtask_review_comment() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.skip_subtask_review_comment() TO service_role;
REVOKE EXECUTE ON FUNCTION public.task_full_id(p_task_id uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.task_full_id(p_task_id uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.trg_dispatch_outbox_on_assign() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.trg_dispatch_outbox_on_assign() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.trg_dispatch_outbox_on_assign() TO service_role;
REVOKE EXECUTE ON FUNCTION public.trg_tasks_human_override_claim() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.trg_tasks_human_override_claim() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.trg_tasks_human_override_claim() TO service_role;
REVOKE EXECUTE ON FUNCTION public.trigger_escalation_alert() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.trigger_escalation_alert() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_escalation_alert() TO service_role;
REVOKE EXECUTE ON FUNCTION public.trigger_resolution_notify() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.trigger_resolution_notify() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_resolution_notify() TO service_role;
REVOKE EXECUTE ON FUNCTION public.update_assignment_outcome() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.update_assignment_outcome() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.update_assignment_outcome() TO service_role;
REVOKE EXECUTE ON FUNCTION public.update_updated_at_column() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.update_updated_at_column() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.update_updated_at_column() TO service_role;
REVOKE EXECUTE ON FUNCTION public.validate_calendar_times() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.validate_calendar_times() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.validate_calendar_times() TO service_role;
REVOKE EXECUTE ON FUNCTION public.vector_index_health() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.vector_index_health() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.vector_index_health() TO service_role;

-- -----------------------------------------------------------------------------
-- Часть 2. Контрольный блок: миграция обязана оставить ожидаемое состояние.
-- -----------------------------------------------------------------------------

DO $check$
DECLARE
  v_bad_public  int;
  v_bad_anon    int;
  v_bad_auth    int;
  v_missing_svc int;
  v_no_sp       int;
BEGIN
  -- (a) ни одна функция public не должна иметь PUBLIC-EXECUTE.
  SELECT count(*) INTO v_bad_public
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND EXISTS (
      SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    );
  IF v_bad_public <> 0 THEN
    RAISE EXCEPTION 'migration 179: % function(s) in public still have PUBLIC EXECUTE', v_bad_public;
  END IF;

  -- (b) ни одна функция public не должна быть достижима из anon.
  SELECT count(*) INTO v_bad_anon
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE');
  IF v_bad_anon <> 0 THEN
    RAISE EXCEPTION 'migration 179: % function(s) in public still executable by anon', v_bad_anon;
  END IF;

  -- (c) authenticated: остаться могут только task_full_id и send_alert_immediate
  --     (вызываются из тел триггеров, срабатывающих от роли вызывающего),
  --     плюс get_task_feed (вызывается из API-роута).
  SELECT count(*) INTO v_bad_auth
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND p.proname NOT IN ('task_full_id', 'send_alert_immediate', 'get_task_feed');
  IF v_bad_auth <> 0 THEN
    RAISE EXCEPTION 'migration 179: % unexpected function(s) still executable by authenticated', v_bad_auth;
  END IF;

  -- (d) у всех 45 должен остаться EXECUTE у service_role.
  SELECT count(*) INTO v_missing_svc
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND has_function_privilege('service_role', p.oid, 'EXECUTE') = false
    AND p.proname IN (
      'assign_task_number','bump_task_version','cascade_unblock','enqueue_duplicate_check',
      'find_duplicate_tasks','find_task_by_full_id','gc_bot_review_fix_pending',
      'gc_consolidation_errors','gc_enrichment_queue_failed','gc_ops_history','gc_task_events',
      'gc_telegram_message_queue','get_task_subgraph','invalidate_task_embedding',
      'match_agent_memory','match_doc_chunks','match_tasks','merge_subtask_on_done',
      'notify_handoff_chain','notify_task_assignment','notify_task_done','notify_task_review',
      'notify_task_started','notify_worker_added','ops_error','ops_publisher_tick',
      'persist_result_on_done','prevent_task_prefix_update','record_assignment_snapshot',
      'record_task_column_move','review_state_check','send_alert_immediate',
      'skip_subtask_review_comment','task_full_id','trg_dispatch_outbox_on_assign',
      'trg_tasks_human_override_claim','trigger_escalation_alert','trigger_resolution_notify',
      'update_assignment_outcome','update_updated_at_column','validate_calendar_times',
      'vector_index_health','assert_vector_index_health','document_duplicate_report'
    );
  IF v_missing_svc <> 0 THEN
    RAISE EXCEPTION 'migration 179: % function(s) lost EXECUTE for service_role', v_missing_svc;
  END IF;

  -- (e) у всех функций public должен быть явный search_path.
  SELECT count(*) INTO v_no_sp
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND coalesce(array_to_string(p.proconfig, ','), '') NOT LIKE '%search_path%';
  IF v_no_sp <> 0 THEN
    RAISE EXCEPTION 'migration 179: % function(s) in public still have mutable search_path', v_no_sp;
  END IF;
END
$check$;

COMMIT;

-- PostgREST должен перечитать схему, иначе в его кэше останутся старые
-- определения вызываемых anon функций.
NOTIFY pgrst, 'reload schema';
