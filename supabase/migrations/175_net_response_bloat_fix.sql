-- ============================================================================
-- 175_net_response_bloat_fix.sql
-- Устранение bloat в net._http_response (аудит нагрузки:
-- docs/audit/load-implementation-plan.md, шаг 1б).
--
-- Измерено на боевой БД (Management API, read-only):
--   2026-12-18: heap net._http_response = 141,7 МБ (148 578 304 Б),
--                total = 145,3 МБ (152 363 008 Б), 2 051 строка,
--                очередь net.http_request_queue = 0;
--   * строки удаляет pg_net (TTL ~6 ч) и public.gc_extension_tables() (миграция 144),
--     но место не возвращается: autovacuum_count = 0, last_autovacuum = null;
--   * рост +10,7 МБ/сут (снимок 18.12); каждый seq scan по таблице читает весь heap
--     (record_pg_net_health() — 9 136 мс среднее, 74,4 млн мс суммарно за 8 140 вызовов).
--
-- ВАЖНО 1: сжатие файла (VACUUM FULL) — ОПЕРАЦИОННЫЙ шаг вне транзакции, в окно
-- низкой нагрузки; он берёт ACCESS EXCLUSIVE на таблицу расширения pg_net.
-- ВАЖНО 2 (проверено 2026-12-18): pg_net пишет ОТВЕТЫ в net._http_response, поэтому
-- под ACCESS EXCLUSIVE вставки pg_net блокируются — окно выбирать по «тишине»:
-- перед запуском очередь net.http_request_queue должна быть пустой.
-- ВАЖНО 3 (проверено 2026-12-18, требование N16 отзыва v8):
--   ALTER TABLE net._http_response SET (...) выполнить НЕЛЬЗЯ — владелец таблицы
--   supabase_admin, роль postgres не суперпользователь и не член supabase_admin
--   (pg_has_role = false) ⇒ «must be owner of table». Автонастройка reloptions
--   отменена. Ночьным VACUUM достаточно: роль postgres имеет MAINTAIN = true
--   (PostgreSQL 17.6) ⇒ VACUUM выполняется без владения.
-- Миграция ниже не сжимает файл — она не даёт bloat вернуться.
-- ============================================================================

SET lock_timeout = '5s';
SET statement_timeout = '120s';

-- 1. Ночная VACUUM-команда pg_cron: VACUUM нельзя выполнять внутри функции
--    (транзакция), поэтому это отдельная команда, а не вызов gc_extension_tables().
--    Права: VACUUM требует владения таблицей ИЛИ привилегии MAINTAIN — у роли
--    postgres MAINTAIN = true (проверено 2026-12-18), владения нет.
--    Перезапись задачи идемпотентна (unschedule + schedule).
SELECT cron.unschedule('vacuum-net-http-response')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'vacuum-net-http-response');

SELECT cron.schedule(
  'vacuum-net-http-response',
  '30 3 * * *',
  'VACUUM net._http_response'
);

-- 2. Проверка после применения (Management API, read-only):
--    SELECT jobname, schedule, command FROM cron.job WHERE jobname = 'vacuum-net-http-response';
--    SELECT count(*) FROM cron.job_run_details WHERE jobid =
--      (SELECT jobid FROM cron.job WHERE jobname = 'vacuum-net-http-response');
--    ⇒ задача создана и отрабатывает (см. критерий Т-3 №12).