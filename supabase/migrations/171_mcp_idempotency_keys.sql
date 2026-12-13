-- 171_mcp_idempotency_keys.sql
-- Хранилище идемпотентности для агентской поверхности (MCP §4.13).
--
-- Зачем. Инструменты записи (create_task, update_task, move_task, add_comment,
-- send_message_to_chat, …) не идемпотентны: повтор того же вызова после
-- таймаута или обрыва связи создаёт вторую задачу / второе сообщение.
-- Клиент не может отличить «сервер не получил» от «сервер получил, ответ
-- потерялся» — поэтому нужен ключ идемпотентности, по которому повторный
-- вызов возвращает РЕЗУЛЬТАТ ПЕРВОГО, а не выполняет мутацию заново.
--
-- Ключ уникален в пределах (доска, агент, инструмент, ключ): разные инструменты
-- не мешают друг другу, а один и тот же ключ у одного агента не может быть
-- использован для двух разных вызовов одного инструмента.
--
-- request_hash — хеш полезной нагрузки. Тот же ключ с ДРУГИМИ аргументами —
-- это ошибка клиента, а не повтор: такой вызов отклоняется (409), а не
-- возвращает чужой результат.
--
-- Жизненный цикл строки:
--   in_progress — вызов принят и выполняется (запись занята);
--   completed   — результат сохранён, повтор отдаёт его из response.
-- Строка с истёкшим expires_at считается отсутствующей: клиент сможет
-- повторить операцию с тем же ключом (окно идемпотентности — 24 часа).
--
-- Очистка: строки удаляются по expires_at (индекс) — приложением не чистятся.

CREATE TABLE IF NOT EXISTS public.mcp_idempotency_keys (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  agent_name      text        NOT NULL,
  tool            text        NOT NULL,
  idempotency_key text        NOT NULL,
  request_hash    text        NOT NULL,
  status          text        NOT NULL DEFAULT 'in_progress'
                  CHECK (status IN ('in_progress', 'completed')),
  response        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_idempotency_keys_scope
  ON public.mcp_idempotency_keys (workspace_id, agent_name, tool, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_mcp_idempotency_keys_expires
  ON public.mcp_idempotency_keys (expires_at);

ALTER TABLE public.mcp_idempotency_keys ENABLE ROW LEVEL SECURITY;

CREATE POLICY "service_role_full_access_on_mcp_idempotency_keys"
  ON public.mcp_idempotency_keys
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMENT ON TABLE public.mcp_idempotency_keys IS
  'Идемпотентность агентских вызовов: повтор с тем же (workspace, agent, tool, idempotency_key) возвращает сохранённый результат.';
