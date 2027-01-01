-- ============================================================================
-- 219_background_worker_auth.sql
-- P1-6: Bearer-аутентификация фоновых Edge Functions
--   (enrich-task, task-embed, doc-process).
--
-- Почему не service_role_key: паттерн 092 — legacy Vault JWT расходится с
-- env-ключом функций. Секрет в Vault + RPC только для service_role, как у
-- bot_notify_cron_secret / agent_runtime_secret / calendar_reminder_cron_secret.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'background_worker_secret') THEN
    PERFORM vault.create_secret(
      encode(gen_random_bytes(32), 'hex'),
      'background_worker_secret',
      'P1-6: Bearer-токен фоновых Edge Functions (enrich-task, task-embed, doc-process).'
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_background_worker_secret()
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'vault', 'public'
AS $$
  SELECT decrypted_secret
  FROM vault.decrypted_secrets
  WHERE name = 'background_worker_secret'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_background_worker_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_background_worker_secret() TO service_role;

COMMENT ON FUNCTION public.get_background_worker_secret() IS
  'P1-6: Bearer-секрет фоновых Edge Functions. Service-role only.';

-- 1. enrich-task-worker — каждую минуту. Задача в проде создана вне
--    репозитория (дрейф), поэтому пересоздаём её с заголовком; тело запроса
--    функция не использует (сама забирает очередь).
SELECT cron.unschedule('enrich-task-worker')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'enrich-task-worker');

SELECT cron.schedule(
  'enrich-task-worker',
  '* * * * *',
  $$
  SELECT net.http_post(
    url     := public.get_edge_fn_url() || '/enrich-task',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(public.get_background_worker_secret(), '')
    ),
    body    := '{}'::jsonb
  );
  $$
);

-- 2. task-embed-sweep — */5 (миграция 130, пересоздаём с Authorization)
SELECT cron.unschedule('task-embed-sweep')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'task-embed-sweep');

SELECT cron.schedule(
  'task-embed-sweep',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url     := public.get_edge_fn_url() || '/task-embed',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(public.get_background_worker_secret(), '')
    ),
    body    := '{}'::jsonb
  );
  $$
);

-- 3. doc-process-tick — */2 (миграция 130, пересоздаём с Authorization)
SELECT cron.unschedule('doc-process-tick')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'doc-process-tick');

SELECT cron.schedule(
  'doc-process-tick',
  '*/2 * * * *',
  $$
  SELECT net.http_post(
    url     := public.get_edge_fn_url() || '/doc-process',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE(public.get_background_worker_secret(), '')
    ),
    body    := '{}'::jsonb
  );
  $$
);
