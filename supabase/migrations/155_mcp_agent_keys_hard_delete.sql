-- Migration 155: MCP-ключи удаляются физически (hard delete) вместо soft revoke.
--
-- DELETE /api/mcp-keys/[keyHash] теперь делает DELETE FROM mcp_agent_keys
-- вместо UPDATE ... SET revoked_at = now(). На таблицу не ссылается ни один FK,
-- а agent_events хранит agent_name текстом — история от строки ключа не
-- зависит, поэтому держать отозванные строки незачем (в проде их накопилось
-- 5, включая временные смоук-ключи).
--
-- Здесь: (1) вычищаем накопившиеся отозванные строки, (2) приводим в
-- соответствие комментарии колонок. Схему не меняем: revoked_at и partial-
-- индексы по нему использует resolveAgentKey и миграция 061.

DELETE FROM public.mcp_agent_keys WHERE revoked_at IS NOT NULL;

COMMENT ON COLUMN public.mcp_agent_keys.revoked_at IS
  'Устарело: API больше не отзывает ключи, а удаляет строку (hard delete). Колонка и partial-индексы оставлены для совместимости (resolveAgentKey фильтрует revoked_at IS NULL, миграция 061).';

COMMENT ON COLUMN public.mcp_agent_keys.expires_at IS
  'Плановое окончание срока жизни ключа. NULL = бессрочный. Проверяется в resolveAgentKey: истёкший ключ не аутентифицируется (401).';
