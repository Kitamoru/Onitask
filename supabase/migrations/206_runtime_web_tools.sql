-- ============================================================================
-- 206_runtime_web_tools.sql
-- onitask · hosted-runtime: инструменты web_search и web_fetch.
--
-- Расширяет agent_events.tool_check: toolExecutor пишет вызовы веб-инструментов
-- в agent_events (аудит/лимит частоты). Без этого события отклонялись CHECK.
-- ============================================================================

ALTER TABLE public.agent_events
  DROP CONSTRAINT IF EXISTS agent_events_tool_check;

ALTER TABLE public.agent_events
  ADD CONSTRAINT agent_events_tool_check
  CHECK (tool = ANY (ARRAY[
    'create_task', 'create_tasks', 'update_task', 'update_tasks',
    'create_subtask', 'delete_task',
    'move_task', 'escalate_task', 'handoff_task', 'undo',
    'add_relation', 'remove_relation', 'add_comment',
    'complete_subtask',
    'send_message_to_chat', 'bot_command',
    'attach_task_file', 'update_doc_section',
    'submit_result', 'create_docx', 'create_xlsx', 'create_pdf', 'create_pptx',
    'web_search', 'web_fetch',
    'human_checkpoint_continue', 'human_checkpoint_accept',
    'human_checkpoint_return', 'human_checkpoint_stop', 'human_unblock',
    'get_tasks_by_column', 'get_workspace_settings', 'get_task_context',
    'get_agent_status',
    'ops_lease', 'ops_heartbeat', 'ops_terminal', 'ops_ack', 'ops_nack', 'ops_reaper',
    'agent_run_submitted', 'agent_run_collected', 'agent_run_failed',
    'agent_attachments_dropped'
  ]::text[]));

COMMENT ON CONSTRAINT agent_events_tool_check ON public.agent_events IS
  'Runtime tools include web_search/web_fetch since 206.';
