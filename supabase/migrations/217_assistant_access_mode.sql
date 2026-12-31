-- ============================================================================
-- 217_assistant_access_mode.sql
-- onitask · Ассистент доски: режим доступа (чтение / исправления / удаление).
--
--   workspace_assistant_settings.access_mode:
--     read_only   — только чтение (по умолчанию, как раньше);
--     edit        — чтение + создание задач, правка полей, комментарии;
--     edit_delete — то же + удаление задач (по правам спросившего, с подтверждением).
--   assistant_questions.access_mode — снимок режима на момент вопроса.
--   assistant_pending_deletions — запросы на удаление, ожидающие подтверждения
--     в чате (ответ «подтверждаю» / «отмена»).
--
-- RLS service-only, как и остальные таблицы ассистента (216).
-- ============================================================================

ALTER TABLE public.workspace_assistant_settings
  ADD COLUMN IF NOT EXISTS access_mode text NOT NULL DEFAULT 'read_only'
  CHECK (access_mode IN ('read_only', 'edit', 'edit_delete'));

ALTER TABLE public.assistant_questions
  ADD COLUMN IF NOT EXISTS access_mode text NOT NULL DEFAULT 'read_only'
  CHECK (access_mode IN ('read_only', 'edit', 'edit_delete'));

COMMENT ON COLUMN public.workspace_assistant_settings.access_mode IS
  'Режим доступа ассистента: read_only (по умолчанию) | edit | edit_delete.';
COMMENT ON COLUMN public.assistant_questions.access_mode IS
  'Снимок access_mode на момент вопроса (для аудита и воркера).';

CREATE TABLE IF NOT EXISTS public.assistant_pending_deletions (
  id                          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  question_id                 uuid        REFERENCES public.assistant_questions(id) ON DELETE SET NULL,
  thread_id                   uuid        REFERENCES public.assistant_threads(id) ON DELETE SET NULL,
  chat_id                     bigint      NOT NULL,
  message_thread_id           bigint,
  requester_telegram_user_id  bigint      NOT NULL,
  requester_worker_id         uuid        NOT NULL REFERENCES public.workers(id) ON DELETE CASCADE,
  task_id                     uuid        REFERENCES public.tasks(id) ON DELETE SET NULL,
  task_full_id                text,
  task_title                  text,
  task_version                integer     NOT NULL,
  status                      text        NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired', 'failed')),
  error                       text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  expires_at                  timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  resolved_at                 timestamptz
);

CREATE INDEX IF NOT EXISTS idx_assistant_pending_deletions_lookup
  ON public.assistant_pending_deletions (chat_id, requester_telegram_user_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_pending_deletions_workspace
  ON public.assistant_pending_deletions (workspace_id);
CREATE INDEX IF NOT EXISTS idx_assistant_pending_deletions_question
  ON public.assistant_pending_deletions (question_id);
CREATE INDEX IF NOT EXISTS idx_assistant_pending_deletions_thread
  ON public.assistant_pending_deletions (thread_id);
CREATE INDEX IF NOT EXISTS idx_assistant_pending_deletions_worker
  ON public.assistant_pending_deletions (requester_worker_id);
CREATE INDEX IF NOT EXISTS idx_assistant_pending_deletions_task
  ON public.assistant_pending_deletions (task_id);

ALTER TABLE public.assistant_pending_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.assistant_pending_deletions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.assistant_pending_deletions TO service_role;

COMMENT ON TABLE public.assistant_pending_deletions IS
  'Ожидающие подтверждения удаления задач из ассистента (ответ «подтверждаю»/«отмена»). TTL 15 минут; service-only.';
