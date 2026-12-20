-- 183_task_column_history_revoke_direct_writes.sql
-- Отзыв прямого доступа anon/authenticated к журналу перемещений задач.
--
-- ЗАМЕР БД (20.12.2026): public.task_column_history — RLS включён, политика
-- только SELECT для authenticated (members_can_view_task_column_history).
-- Привилегии до правки: anon = DELETE/INSERT/SELECT/UPDATE,
-- authenticated = DELETE/INSERT/SELECT/UPDATE, postgres/service_role = полные.
--
-- ЗАЧЕМ: журнал перемещений — системная таблица, приложение не должно писать
-- в неё напрямую. Проверено по коду: единственные читатели и писатели работают
-- через server-клиент на service_role
-- (src/app/api/flow/metrics/route.ts, src/app/api/workspaces/my-data/route.ts,
-- lib/shared/taskMoveActor.ts). Из браузера таблица не читается и не пишется,
-- в публикацию supabase_realtime она не входит.
--
-- ТРИГГЕР: record_task_column_move() вызывается на UPDATE public.tasks и
-- пишет строку истории. Функция invoker-rights, поэтому строка писалась от
-- роли автора UPDATE. После отзыва INSERT от anon/authenticated такая запись
-- не прошла бы. Переводим функцию в SECURITY DEFINER: журнал перемещений
-- пишется от владельца функции (postgres) и больше не зависит от роли,
-- которой принадлежит UPDATE задачи. Именно это делает отзыв привилегий
-- безопасным для любого пути записи.
--
-- service_role и postgres сохраняют полные привилегии и BYPASSRLS.

REVOKE ALL ON TABLE public.task_column_history FROM anon, authenticated;

-- Политика без привилегий мертва: SELECT у anon/authenticated больше не выдан.
DROP POLICY IF EXISTS members_can_view_task_column_history ON public.task_column_history;

CREATE OR REPLACE FUNCTION public.record_task_column_move()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF OLD."column" IS DISTINCT FROM NEW."column" THEN
    INSERT INTO public.task_column_history
      (task_id, from_column, to_column, task_version)
    VALUES
      (NEW.id, OLD."column", NEW."column", NEW.version);
    NEW.moved_to_column_at := NOW();
  END IF;
  RETURN NEW;
END;
$function$;
