-- 151_calendar_event_invitations.sql
-- Приглашения на событие: участник сам решает, попадёт ли событие в его календарь.
--
-- Зачем таблица, а не колонка в calendar_events (как было в 150):
--   • событие в календаре участника нельзя создать без его согласия и без
--     рабочих учётных данных — а они принадлежат ему, и создатель на них
--     повлиять не может;
--   • ошибка записи должна быть видна тому, кто может её починить: участнику,
--     а не создателю («у Булата отвалился календарь» он починить не в силах);
--   • статус ответа нужно хранить: «не ответил», «принял», «отклонил».
--
-- source_event_id — ON DELETE CASCADE: приглашение не живёт без события.
-- Удаление исходника снимает неотвеченные приглашения; принятые копии
-- удаляются как раньше — явно, действием delete_event_cascade в Edge Function.
--
-- copy_event_id — ON DELETE SET NULL: принятая копия может быть удалена
-- отдельно (например, участник удалил её сам), и приглашение при этом
-- остаётся историей, а не исчезает.

CREATE TABLE IF NOT EXISTS public.calendar_event_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  source_event_id uuid NOT NULL
    REFERENCES public.calendar_events(id) ON DELETE CASCADE,
  inviter_profile_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  invitee_profile_id uuid NOT NULL
    REFERENCES public.profiles(id) ON DELETE CASCADE,

  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined')),

  -- Копия в календаре приглашённого, созданная при согласии.
  copy_event_id uuid REFERENCES public.calendar_events(id) ON DELETE SET NULL,

  -- Чтобы после ответа снять кнопки с сообщения-приглашения.
  telegram_chat_id bigint,
  telegram_message_id bigint,

  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,

  -- Один человек получает одно приглашение на одно событие: повторное
  -- создание события с тем же участником не должно плодить приглашения.
  CONSTRAINT calendar_event_invitations_unique
    UNIQUE (source_event_id, invitee_profile_id)
);

COMMENT ON TABLE public.calendar_event_invitations IS
  'Приглашения на событие: создатель зовёт, участник принимает или отклоняет.';

-- Поиск неотвеченных приглашений участника — всегда точечный, поэтому частичный.
CREATE INDEX IF NOT EXISTS idx_calendar_event_invitations_invitee
  ON public.calendar_event_invitations (invitee_profile_id)
  WHERE status = 'pending';

-- RLS включён, политик нет намеренно: с таблицей работает только бот
-- сервисным ключом (как и с остальными календарными таблицами).
ALTER TABLE public.calendar_event_invitations ENABLE ROW LEVEL SECURITY;
