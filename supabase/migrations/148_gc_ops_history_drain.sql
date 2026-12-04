-- ============================================================================
-- 148_gc_ops_history_drain.sql
-- GC ops-истории (073): дочистка очереди вместо одной пачки за ночь.
--
-- Проблема: gc_ops_history(p_batch) удалял максимум p_batch строк за вызов,
-- а крон 'gc-ops-history' срабатывает раз в сутки (0 4 * * *). При потоке
-- больше 5000 закрытых исполнений в сутки очередь на удаление росла бы
-- бесконечно — вместе с dispatch_receipts и agent_runs (execution_id FK
-- ON DELETE CASCADE).
--
-- Решение: функция повторяет пачку, пока очередь не опустеет, с общим
-- потолком итераций (c_max_batches), чтобы один ночной прогон не раздувал
-- транзакцию (plpgsql-функция выполняется в одной транзакции).
--
-- Сигнатура НЕ меняется: крон 'gc-ops-history' и types/supabase.ts
-- (gc_ops_history: { Args: { p_batch?: number } }) остаются валидными.
-- Права не трогаем — CREATE OR REPLACE сохраняет владельца и ACL.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.gc_ops_history(p_batch int DEFAULT 5000)
RETURNS int
LANGUAGE plpgsql
SET search_path = 'public'
AS $$
DECLARE
  v_deleted     int := 0;
  v_tmp         int := 0;
  v_iterations  int := 0;
  -- Потолок работы за один вызов: c_max_batches * p_batch строк.
  -- Если поток превышает этот объём за сутки — поднимать частоту крона,
  -- а не потолок (длинная транзакция на больших таблицах опаснее отставания).
  c_max_batches CONSTANT int := 50;
BEGIN
  -- Защита от p_batch <= 0: иначе пачка всегда «неполная» и цикл крутится
  -- до потолка вхолостую.
  p_batch := GREATEST(COALESCE(p_batch, 5000), 1);

  -- dispatch_outbox: 'published' = забрана ops_lease (миграция 062), доставка
  -- больше не требуется; receipts ссылаются на outbox_id ON DELETE SET NULL.
  LOOP
    EXIT WHEN v_iterations >= c_max_batches;

    DELETE FROM public.dispatch_outbox
    WHERE id IN (
      SELECT id
      FROM public.dispatch_outbox
      WHERE status = 'published'
        AND published_at < now() - interval '7 days'
      LIMIT p_batch
    );
    GET DIAGNOSTICS v_tmp = ROW_COUNT;
    v_deleted := v_deleted + v_tmp;
    v_iterations := v_iterations + 1;

    -- Неполная пачка = очередь пуста.
    EXIT WHEN v_tmp < p_batch;
  END LOOP;

  -- task_executions: закрытые/истёкшие старше 30 дней. dispatch_receipts
  -- удаляются каскадом (execution_id FK ON DELETE CASCADE), agent_runs —
  -- тоже (execution_id FK ON DELETE CASCADE).
  LOOP
    EXIT WHEN v_iterations >= c_max_batches;

    DELETE FROM public.task_executions
    WHERE id IN (
      SELECT id
      FROM public.task_executions
      WHERE status IN ('closed', 'expired')
        AND closed_at < now() - interval '30 days'
      LIMIT p_batch
    );
    GET DIAGNOSTICS v_tmp = ROW_COUNT;
    v_deleted := v_deleted + v_tmp;
    v_iterations := v_iterations + 1;

    EXIT WHEN v_tmp < p_batch;
  END LOOP;

  RETURN v_deleted;
END;
$$;

COMMENT ON FUNCTION public.gc_ops_history(int) IS
  'Arch 0.9 history GC: dispatch_outbox published старше 7 дней + task_executions closed/expired старше 30 дней (receipts и agent_runs каскадом). С 148 дочищает очередь пачками до пустой (потолок 50 пачек за вызов) вместо одной пачки за ночь.';
