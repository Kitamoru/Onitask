-- ============================================================================
-- 195_agent_attachments_and_kb_write.sql
-- onitask · MCP: вложение файлов агентом в задачу (attach_task_file) и
-- аккуратное дописывание знаний в документы KB (update_doc_section).
--
-- 1. Расширяет agent_events_tool_check новыми инструментами аудита.
-- 2. Добавляет атомарный bootstrap-механизм для единственного документа
--    истории доски (history.md), создаваемого только если у доски ещё нет
--    документов и маркер history_doc_id ещё не выставлен.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Аудит agent_events: новые инструменты
-- ---------------------------------------------------------------------------
ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    -- доменные мутации агента
    'create_task', 'update_task', 'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'add_relation', 'remove_relation', 'add_comment',
    'complete_subtask',
    'send_message_to_chat', 'bot_command',
    -- ONIT-112 / ONIT-113: вложения задачи и запись в KB
    'attach_task_file', 'update_doc_section',
    -- read-only инструменты (в журнал не пишут; перечислены для полноты)
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    -- ops (Arch 0.9)
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    -- agent-runtime
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]));

-- ---------------------------------------------------------------------------
-- 2. Bootstrap документа истории доски (ONIT-113)
-- ---------------------------------------------------------------------------
-- Создаёт ровно один history.md на доску и только если в доске ещё нет
-- документов. Маркер doc_kb_config.history_doc_id остаётся навсегда: если
-- человек удалил историю, автоматически она больше не пересоздаётся.
-- Атомарность: строка workspace_settings блокируется FOR UPDATE, поэтому
-- параллельные bootstrap-вызовы сериализуются.
CREATE OR REPLACE FUNCTION public.create_board_history_document(
  p_workspace_id uuid,
  p_uploaded_by uuid,
  p_filename text,
  p_size_bytes integer,
  p_checksum text,
  p_storage_path text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $$
DECLARE
  v_cfg jsonb;
  v_doc_count integer;
  v_id uuid;
BEGIN
  IF p_workspace_id IS NULL THEN
    RAISE EXCEPTION 'workspace_id_required';
  END IF;
  IF p_filename IS NULL OR btrim(p_filename) = '' THEN
    RAISE EXCEPTION 'filename_required';
  END IF;
  IF p_size_bytes IS NULL OR p_size_bytes <= 0 THEN
    RAISE EXCEPTION 'size_bytes_required';
  END IF;
  IF p_checksum IS NULL OR btrim(p_checksum) = '' THEN
    RAISE EXCEPTION 'checksum_required';
  END IF;
  IF p_storage_path IS NULL OR btrim(p_storage_path) = '' THEN
    RAISE EXCEPTION 'storage_path_required';
  END IF;

  SELECT COALESCE(doc_kb_config, '{}'::jsonb)
    INTO v_cfg
    FROM public.workspace_settings
   WHERE workspace_id = p_workspace_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace_settings_not_found';
  END IF;

  IF COALESCE(v_cfg->>'history_doc_id', '') <> '' THEN
    RAISE EXCEPTION 'history_doc_disabled';
  END IF;

  SELECT count(*) INTO v_doc_count
    FROM public.workspace_documents
   WHERE workspace_id = p_workspace_id;

  IF v_doc_count > 0 THEN
    RAISE EXCEPTION 'workspace_documents_exist';
  END IF;

  INSERT INTO public.workspace_documents (
    workspace_id, filename, file_type, size_bytes, checksum,
    chunk_count, status, uploaded_by, storage_path
  )
  VALUES (
    p_workspace_id, p_filename, 'markdown', p_size_bytes, p_checksum,
    0, 'processing', p_uploaded_by, p_storage_path
  )
  RETURNING id INTO v_id;

  UPDATE public.workspace_settings
     SET doc_kb_config = COALESCE(doc_kb_config, '{}'::jsonb)
                         || jsonb_build_object('history_doc_id', v_id::text)
   WHERE workspace_id = p_workspace_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_board_history_document(uuid, uuid, text, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_board_history_document(uuid, uuid, text, integer, text, text)
  TO service_role;

COMMENT ON FUNCTION public.create_board_history_document(uuid, uuid, text, integer, text, text) IS
  'ONIT-113: атомарно создаёт единственный history.md доски (только при 0 документах и пустом doc_kb_config.history_doc_id). Service-only.';
