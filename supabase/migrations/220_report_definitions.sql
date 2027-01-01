-- ============================================================================
-- 220_report_definitions.sql
-- onitask · Сохранённые определения отчётов (кастомные отчёты/аналитика).
--
--   report_definitions — JSON-описание отчёта (schema_version 1) на workspace;
--   уникальность активного имени (lower(name)) в пределах доски;
--   RLS service-only: доступ только через доменные функции/роуты с проверкой
--   членства и видимости (private — создатель + owner/admin, workspace — все).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.report_definitions (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description  text,
  definition   jsonb       NOT NULL,
  visibility   text        NOT NULL DEFAULT 'workspace'
                           CHECK (visibility IN ('private', 'workspace')),
  is_archived  boolean     NOT NULL DEFAULT false,
  created_by   uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  updated_by   uuid        REFERENCES public.workers(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  version      integer     NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_report_definitions_workspace_archived
  ON public.report_definitions (workspace_id, is_archived);
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_definitions_workspace_name_active
  ON public.report_definitions (workspace_id, lower(name))
  WHERE is_archived = false;
CREATE INDEX IF NOT EXISTS idx_report_definitions_created_by
  ON public.report_definitions (created_by);

DROP TRIGGER IF EXISTS trg_report_definitions_updated_at ON public.report_definitions;
CREATE TRIGGER trg_report_definitions_updated_at
  BEFORE UPDATE ON public.report_definitions
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.report_definitions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.report_definitions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.report_definitions TO service_role;

COMMENT ON TABLE public.report_definitions IS
  'Сохранённые определения отчётов (JSON schema_version 1): приватные и общие на доску. Service-only; доступ проверяют доменные тулы.';
