-- ============================================================================
-- 216_board_assistant.sql
-- onitask · Ассистент доски в Telegram-чатах (read-only Q&A через агента).
--
--   workspace_assistant_settings — один активный ассистент на доску + политики
--                                  (kb_only/kb_and_board), аудитория, web/files.
--   workspace_telegram_chats.assistant_enabled — чекбокс «разрешить ассистента
--                                  в этом чате» (по умолчанию false).
--   assistant_threads / assistant_messages — треды и история Q&A.
--   assistant_questions — очередь вопросов (dedup по telegram_update_id),
--                         статусы pending/processing/done/failed/skipped.
--
-- RPC (service_role):
--   claim_assistant_question(p_question_id uuid DEFAULT NULL) — атомарный клейм
--   sweep_assistant_questions() — возврат зависших processing > 2 мин, TTL тредов
--
-- Все таблицы service-only (RLS без политик), REVOKE/GRANT как в 213/193.
-- pg_cron: assistant-sweep раз в минуту → POST /api/assistant/sweep
--          (URL из Vault: assistant_sweep_url; Bearer service_role_key).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Настройки ассистента: одна строка на доску
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.workspace_assistant_settings (
  workspace_id  uuid        PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  connector_id  uuid        NOT NULL REFERENCES public.agent_connectors(id) ON DELETE CASCADE,
  policy        text        NOT NULL DEFAULT 'kb_only'
                            CHECK (policy IN ('kb_only', 'kb_and_board')),
  audience      text        NOT NULL DEFAULT 'members'
                            CHECK (audience IN ('members', 'admins')),
  web_enabled   boolean     NOT NULL DEFAULT false,
  files_enabled boolean     NOT NULL DEFAULT false,
  history_limit integer     NOT NULL DEFAULT 10
                            CHECK (history_limit BETWEEN 1 AND 50),
  created_by    uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workspace_assistant_settings_connector
  ON public.workspace_assistant_settings (connector_id);
CREATE INDEX IF NOT EXISTS idx_workspace_assistant_settings_created_by
  ON public.workspace_assistant_settings (created_by);

DROP TRIGGER IF EXISTS trg_workspace_assistant_settings_updated_at ON public.workspace_assistant_settings;
CREATE TRIGGER trg_workspace_assistant_settings_updated_at
  BEFORE UPDATE ON public.workspace_assistant_settings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.workspace_assistant_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.workspace_assistant_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.workspace_assistant_settings TO service_role;

COMMENT ON TABLE public.workspace_assistant_settings IS
  'Ассистент доски: одна активная связка workspace→agent_connector + политики (kb_only/kb_and_board), аудитория, web/files. Service-only.';

-- ---------------------------------------------------------------------------
-- 2. Чекбокс чата «разрешить ассистента»
-- ---------------------------------------------------------------------------
ALTER TABLE public.workspace_telegram_chats
  ADD COLUMN IF NOT EXISTS assistant_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.workspace_telegram_chats.assistant_enabled IS
  'Ассистент доски отвечает в этом чате на @упоминание (по умолчанию false). Ответы видны всем участникам чата.';

-- ---------------------------------------------------------------------------
-- 3. Треды и сообщения
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.assistant_threads (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  chat_id            bigint      NOT NULL,
  telegram_thread_id bigint,
  root_message_id    bigint,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_assistant_threads_workspace_chat
  ON public.assistant_threads (workspace_id, chat_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_threads_chat_topic
  ON public.assistant_threads (chat_id, telegram_thread_id)
  WHERE telegram_thread_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_assistant_threads_updated_at ON public.assistant_threads;
CREATE TRIGGER trg_assistant_threads_updated_at
  BEFORE UPDATE ON public.assistant_threads
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.assistant_threads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.assistant_threads FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.assistant_threads TO service_role;

COMMENT ON TABLE public.assistant_threads IS
  'Треды ассистента доски в Telegram-чате (реплай/форумная тема). Service-only; TTL 30 дней чистит sweep.';

CREATE TABLE IF NOT EXISTS public.assistant_messages (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id           uuid        NOT NULL REFERENCES public.assistant_threads(id) ON DELETE CASCADE,
  workspace_id        uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  chat_id             bigint      NOT NULL,
  telegram_message_id bigint,
  role                text        NOT NULL CHECK (role IN ('user', 'assistant')),
  telegram_user_id    bigint,
  worker_id           uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  content             text        NOT NULL,
  metadata            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_assistant_messages_thread_created
  ON public.assistant_messages (thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_workspace
  ON public.assistant_messages (workspace_id);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_worker
  ON public.assistant_messages (worker_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_assistant_messages_chat_tg_message
  ON public.assistant_messages (chat_id, telegram_message_id)
  WHERE telegram_message_id IS NOT NULL;

ALTER TABLE public.assistant_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.assistant_messages FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.assistant_messages TO service_role;

COMMENT ON TABLE public.assistant_messages IS
  'История сообщений тредов ассистента (user/assistant, telegram_message_id, metadata с usage/инструментами). Service-only.';

-- ---------------------------------------------------------------------------
-- 4. Очередь вопросов
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.assistant_questions (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  connector_id         uuid        NOT NULL REFERENCES public.agent_connectors(id) ON DELETE CASCADE,
  chat_id              bigint      NOT NULL,
  thread_id            uuid        REFERENCES public.assistant_threads(id) ON DELETE SET NULL,
  telegram_update_id   bigint      UNIQUE,
  telegram_user_id     bigint      NOT NULL,
  worker_id            uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  role                 text        NOT NULL,
  question             text        NOT NULL,
  reply_to_message_id  bigint,
  message_thread_id    bigint,
  policy               text        NOT NULL CHECK (policy IN ('kb_only', 'kb_and_board')),
  audience             text        NOT NULL CHECK (audience IN ('members', 'admins')),
  web_enabled          boolean     NOT NULL DEFAULT false,
  files_enabled        boolean     NOT NULL DEFAULT false,
  status               text        NOT NULL DEFAULT 'pending'
                                   CHECK (status IN ('pending', 'processing', 'done', 'failed', 'skipped')),
  attempts             integer     NOT NULL DEFAULT 0,
  error                text,
  answer_message_id    bigint,
  metadata             jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  started_at           timestamptz,
  finished_at          timestamptz
);

CREATE INDEX IF NOT EXISTS idx_assistant_questions_status_created
  ON public.assistant_questions (status, created_at);
CREATE INDEX IF NOT EXISTS idx_assistant_questions_chat_created
  ON public.assistant_questions (chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_questions_workspace_created
  ON public.assistant_questions (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_questions_connector
  ON public.assistant_questions (connector_id);
CREATE INDEX IF NOT EXISTS idx_assistant_questions_thread
  ON public.assistant_questions (thread_id);
CREATE INDEX IF NOT EXISTS idx_assistant_questions_worker
  ON public.assistant_questions (worker_id);

ALTER TABLE public.assistant_questions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.assistant_questions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.assistant_questions TO service_role;

COMMENT ON TABLE public.assistant_questions IS
  'Очередь вопросов ассистента доски: dedup по telegram_update_id, статусы, аудит (роль/политика/инструменты/usage в metadata). Service-only.';

-- ---------------------------------------------------------------------------
-- 5. RPC: claim_assistant_question + sweep_assistant_questions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_assistant_question(
  p_question_id uuid DEFAULT NULL
)
RETURNS SETOF public.assistant_questions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
BEGIN
  IF p_question_id IS NOT NULL THEN
    RETURN QUERY
    UPDATE public.assistant_questions
       SET status = 'processing',
           started_at = now(),
           attempts = attempts + 1
     WHERE id = p_question_id
       AND status = 'pending'
    RETURNING *;
    RETURN;
  END IF;

  RETURN QUERY
  WITH next AS (
    SELECT id
      FROM public.assistant_questions
     WHERE status = 'pending'
     ORDER BY created_at
     LIMIT 1
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.assistant_questions q
     SET status = 'processing',
         started_at = now(),
         attempts = q.attempts + 1
    FROM next
   WHERE q.id = next.id
  RETURNING q.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_assistant_question(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_assistant_question(uuid) TO service_role;

COMMENT ON FUNCTION public.claim_assistant_question(uuid) IS
  'Атомарно переводит pending-вопрос ассистента в processing (attempts+1): по id или первый pending (SKIP LOCKED). Service-role only.';

CREATE OR REPLACE FUNCTION public.sweep_assistant_questions()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_requeued int := 0;
  v_failed   int := 0;
  v_deleted  int := 0;
BEGIN
  UPDATE public.assistant_questions
     SET status = 'pending',
         started_at = NULL,
         error = 'stale_reclaim'
   WHERE status = 'processing'
     AND started_at < now() - interval '2 minutes'
     AND attempts < 2;
  GET DIAGNOSTICS v_requeued = ROW_COUNT;

  UPDATE public.assistant_questions
     SET status = 'failed',
         error = 'timeout',
         finished_at = now()
   WHERE status = 'processing'
     AND started_at < now() - interval '2 minutes'
     AND attempts >= 2;
  GET DIAGNOSTICS v_failed = ROW_COUNT;

  DELETE FROM public.assistant_threads
   WHERE updated_at < now() - interval '30 days';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN jsonb_build_object(
    'requeued', v_requeued,
    'failed', v_failed,
    'threads_deleted', v_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sweep_assistant_questions()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_assistant_questions() TO service_role;

COMMENT ON FUNCTION public.sweep_assistant_questions() IS
  'Sweep ассистента: зависшие processing (>2 мин) → pending (attempts<2) или failed; удаляет треды старше 30 дней. Service-role only.';

-- ---------------------------------------------------------------------------
-- 6. Cron: assistant-sweep раз в минуту → Next /api/assistant/sweep
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'assistant_sweep_url') THEN
    PERFORM vault.create_secret(
      'https://onitask.vercel.app/api/assistant/sweep',
      'assistant_sweep_url',
      'URL sweep-воркера ассистента доски (pg_cron).'
    );
  END IF;
END $$;

SELECT cron.unschedule('assistant-sweep')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'assistant-sweep');

SELECT cron.schedule(
  'assistant-sweep',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'assistant_sweep_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || COALESCE((SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key'), '')
    ),
    body := '{}'::jsonb
  );
  $$
);
