-- ============================================================================
-- 204_tasks_escalation_reason_checkpoint.sql
-- onitask · ONIT-71: escalation_reason='checkpoint' для контрольных точек.
-- ============================================================================

ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_escalation_reason_check;

ALTER TABLE public.tasks ADD CONSTRAINT tasks_escalation_reason_check
  CHECK (escalation_reason = ANY (ARRAY[
    'insufficient_context'::text,
    'conflicting_requirements'::text,
    'blocked_by'::text,
    'out_of_scope'::text,
    'max_attempts'::text,
    'checkpoint'::text
  ]));
