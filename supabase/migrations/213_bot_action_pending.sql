-- ============================================================================
-- 213_bot_action_pending.sql
-- Telegram-бот: ожидание текстового ввода и выбор участника (handoff/reassign).
--
--   bot_input_pending  — пользователь нажал «Ответить»/«Вернуть» и бот ждёт
--                        текст: kind = escalation_answer | checkpoint_return |
--                        question_answer. Одна активная строка на
--                        (chat_id, telegram_user_id), TTL 15 минут.
--   bot_choice_pending — список участников для выбора (handoff/reassign):
--                        target_worker_ids + короткий id строки в callback_data
--                        (два UUID в callback_data 64 байта не помещаются).
--
-- RLS включён, политик нет — доступ только у service_role (как
-- bot_review_fix_pending, миграция 051/106). Гранты явно ужесточены по
-- образцу 193.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.bot_input_pending (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              text NOT NULL CHECK (kind IN ('escalation_answer', 'checkpoint_return', 'question_answer')),
  workspace_id      uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  task_id           uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  chat_id           bigint NOT NULL,
  telegram_user_id  bigint NOT NULL,
  prompt_message_id bigint NOT NULL,
  card_message_id   bigint,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  CONSTRAINT bot_input_pending_prompt_unique UNIQUE (prompt_message_id),
  CONSTRAINT bot_input_pending_owner_unique UNIQUE (chat_id, telegram_user_id)
);

CREATE INDEX IF NOT EXISTS idx_bot_input_pending_chat_expires
  ON public.bot_input_pending (chat_id, expires_at);

ALTER TABLE public.bot_input_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bot_input_pending FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.bot_input_pending TO service_role;

COMMENT ON TABLE public.bot_input_pending IS
  'Ожидание текстового ввода Telegram-бота (ответ на эскалацию/вопрос, причина возврата контрольной точки). Одна активная строка на chat_id+telegram_user_id, TTL 15 минут. Service-only.';

CREATE TABLE IF NOT EXISTS public.bot_choice_pending (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              text NOT NULL CHECK (kind IN ('handoff_target', 'reassign_target')),
  workspace_id      uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  task_id           uuid REFERENCES public.tasks(id) ON DELETE CASCADE,
  source_worker_id  uuid REFERENCES public.workers(id) ON DELETE CASCADE,
  chat_id           bigint NOT NULL,
  telegram_user_id  bigint NOT NULL,
  message_id        bigint,
  card_message_id   bigint,
  target_worker_ids uuid[] NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  CONSTRAINT bot_choice_pending_owner_unique UNIQUE (chat_id, telegram_user_id),
  CONSTRAINT bot_choice_pending_target CHECK (
    (kind = 'handoff_target' AND task_id IS NOT NULL) OR
    (kind = 'reassign_target' AND source_worker_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_bot_choice_pending_chat_expires
  ON public.bot_choice_pending (chat_id, expires_at);

ALTER TABLE public.bot_choice_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bot_choice_pending FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.bot_choice_pending TO service_role;

COMMENT ON TABLE public.bot_choice_pending IS
  'Выбор участника для handoff/reassign из Telegram-чата: упорядоченный target_worker_ids + короткий id строки в callback_data. Одна активная строка на chat_id+telegram_user_id, TTL 15 минут. Service-only.';
