-- ============================================================================
-- 210_task_service_writes_smoke.sql — дымовой прогон version-neutral записей 210.
--
-- ЗАПУСК: psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/scripts/210_task_service_writes_smoke.sql
-- или одним execute_sql (Management API).
--
-- ЧТО ДЕЛАЕТ. В одной транзакции (всё внутри DO, в конце принудительный откат)
-- создаёт временные задачи и проверяет:
--   1) обычный UPDATE tasks бампает version (INV-09 не сломан);
--   2) UPDATE под onitask.skip_version_bump='1' версию не меняет;
--   3) apply_task_enrichment: applied=true без bump; stale expected_version →
--      applied=false и значение не перезаписано;
--   4) apply_task_embedding: applied=true без bump; stale → applied=false;
--      неверная размерность → error=invalid_embedding;
--   5) cascade_unblock снимает is_blocked без bump версии зависимой задачи и
--      не «протекает» на последующие UPDATE в той же транзакции.
--
-- Ожидаемый вывод: ERROR: SMOKE_RESULT=PASS (ERROR — нормально: откат).
-- ============================================================================

DO $smoke$
DECLARE
  v_ws uuid;
  v_a uuid;
  v_b uuid;
  v_ver0 int;
  v_ver1 int;
  v_ver2 int;
  v_res jsonb;
  v_cw int;
  v_is_blocked boolean;
BEGIN
  SELECT id INTO v_ws FROM public.workspaces ORDER BY created_at NULLS LAST LIMIT 1;
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'SMOKE_RESULT=SKIP (нет workspace)';
  END IF;

  -- 1. Обычный UPDATE бампает версию.
  INSERT INTO public.tasks (workspace_id, title, "column")
  VALUES (v_ws, 'smoke 210 task', 'in_progress')
  RETURNING id, version INTO v_a, v_ver0;

  UPDATE public.tasks SET priority = priority WHERE id = v_a;
  SELECT version INTO v_ver1 FROM public.tasks WHERE id = v_a;
  IF v_ver1 <> v_ver0 + 1 THEN
    RAISE EXCEPTION 'FAIL: normal update did not bump (% -> %)', v_ver0, v_ver1;
  END IF;

  -- 2. Флаг skip_version_bump сохраняет версию.
  PERFORM pg_catalog.set_config('onitask.skip_version_bump', '1', true);
  UPDATE public.tasks SET cognitive_weight = COALESCE(cognitive_weight, 1) WHERE id = v_a;
  PERFORM pg_catalog.set_config('onitask.skip_version_bump', '0', true);
  SELECT version, cognitive_weight INTO v_ver2, v_cw FROM public.tasks WHERE id = v_a;
  IF v_ver2 <> v_ver1 THEN
    RAISE EXCEPTION 'FAIL: skip flag update bumped (% -> %)', v_ver1, v_ver2;
  END IF;

  -- 3. apply_task_enrichment.
  v_res := public.apply_task_enrichment(v_a, v_ver2, 2);
  IF (v_res->>'applied')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: apply_task_enrichment not applied: %', v_res;
  END IF;
  SELECT version, cognitive_weight INTO v_ver1, v_cw FROM public.tasks WHERE id = v_a;
  IF v_ver1 <> v_ver2 OR v_cw <> 2 THEN
    RAISE EXCEPTION 'FAIL: enrichment changed version/value (% %)', v_ver1, v_cw;
  END IF;

  v_res := public.apply_task_enrichment(v_a, v_ver2 - 1, 3);
  IF (v_res->>'applied')::boolean IS TRUE THEN
    RAISE EXCEPTION 'FAIL: stale enrichment applied';
  END IF;
  SELECT cognitive_weight INTO v_cw FROM public.tasks WHERE id = v_a;
  IF v_cw <> 2 THEN
    RAISE EXCEPTION 'FAIL: stale enrichment overwrote value (%)', v_cw;
  END IF;

  -- 4. apply_task_embedding.
  v_res := public.apply_task_embedding(
    v_a, v_ver1, array_fill(0.1::double precision, ARRAY[1024]), 'smoke-hash', now()
  );
  IF (v_res->>'applied')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: embedding not applied: %', v_res;
  END IF;
  SELECT version INTO v_ver2 FROM public.tasks WHERE id = v_a;
  IF v_ver2 <> v_ver1 THEN
    RAISE EXCEPTION 'FAIL: embedding bumped version (% -> %)', v_ver1, v_ver2;
  END IF;

  v_res := public.apply_task_embedding(
    v_a, v_ver1 - 1, array_fill(0.1::double precision, ARRAY[1024]), 'stale-hash', now()
  );
  IF (v_res->>'applied')::boolean IS TRUE THEN
    RAISE EXCEPTION 'FAIL: stale embedding applied';
  END IF;

  v_res := public.apply_task_embedding(
    v_a, v_ver1, array_fill(0.1::double precision, ARRAY[3]), 'bad-hash', now()
  );
  IF v_res->>'error' IS DISTINCT FROM 'invalid_embedding' THEN
    RAISE EXCEPTION 'FAIL: invalid embedding not rejected: %', v_res;
  END IF;

  -- 5. cascade_unblock: is_blocked без bump + восстановление флага.
  INSERT INTO public.tasks (workspace_id, title, "column")
  VALUES (v_ws, 'smoke 210 dependent', 'backlog')
  RETURNING id INTO v_b;

  INSERT INTO public.task_relations (workspace_id, from_task_id, to_task_id, relation_type, weight)
  VALUES (v_ws, v_a, v_b, 'blocks', 1);

  SELECT version, is_blocked INTO v_ver1, v_is_blocked FROM public.tasks WHERE id = v_b;
  IF v_is_blocked IS NOT TRUE THEN
    UPDATE public.tasks SET is_blocked = true WHERE id = v_b;
    SELECT version INTO v_ver1 FROM public.tasks WHERE id = v_b;
  END IF;

  UPDATE public.tasks SET "column" = 'done' WHERE id = v_a;

  SELECT version, is_blocked INTO v_ver2, v_is_blocked FROM public.tasks WHERE id = v_b;
  IF v_is_blocked IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: cascade_unblock did not unblock: %', v_is_blocked;
  END IF;
  IF v_ver2 IS DISTINCT FROM v_ver1 THEN
    RAISE EXCEPTION 'FAIL: cascade_unblock bumped version (% -> %)', v_ver1, v_ver2;
  END IF;

  UPDATE public.tasks SET priority = priority WHERE id = v_b;
  IF (SELECT version FROM public.tasks WHERE id = v_b) <> v_ver2 + 1 THEN
    RAISE EXCEPTION 'FAIL: skip flag leaked after cascade';
  END IF;

  RAISE EXCEPTION 'SMOKE_RESULT=PASS';
END;
$smoke$;
