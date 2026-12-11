-- Migration 165: постоянное состояние пункта очереди «Требует внимания» (ONIT-82).
--
-- Зачем: пункт «блокер снят» (unblocked) без постоянной отметки «обработано»
-- появляется при каждой загрузке — источник (orphan_blockers) сам по себе не
-- помнит, что человек уже вернул задачу в работу. Та же таблица обслуживает
-- отложенные пункты (ONIT-88): snoozed_until.
--
-- Идентификатор пункта — (workspace_id, item_kind, item_ref): item_ref равен
-- task_id для задачных видов, worker_id для overload и id прогона для failed.
-- processed_at IS NULL = пункт открыт.

CREATE TABLE IF NOT EXISTS public.attention_item_state (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  item_kind     text        NOT NULL CHECK (
                  item_kind IN ('question', 'decision', 'failed', 'unblocked', 'review', 'overload', 'waiting_agent')
                ),
  item_ref      uuid        NOT NULL,
  processed_at  timestamptz,
  processed_by  uuid,
  snoozed_until timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, item_kind, item_ref)
);

-- Выдача очереди читает только открытые пункты.
CREATE INDEX IF NOT EXISTS idx_attention_item_state_open
  ON public.attention_item_state (workspace_id, item_kind)
  WHERE processed_at IS NULL;

ALTER TABLE public.attention_item_state ENABLE ROW LEVEL SECURITY;

-- Пишет и читает только API-слой (service role); клиенту таблица не нужна.
CREATE POLICY "service_role_full_access_on_attention_item_state"
  ON public.attention_item_state
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMENT ON TABLE public.attention_item_state IS
  'Состояние пункта очереди «Требует внимания»: processed_at = обработано (пункт закрыт), snoozed_until = отложено. processed_by — workers.id, без FK: воркер может быть удалён, а историю отметки терять нельзя.';
