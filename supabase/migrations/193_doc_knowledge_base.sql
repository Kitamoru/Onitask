-- ============================================================================
-- 193_doc_knowledge_base.sql
-- onitask · База знаний документов: метаданные Markdown, находки линта/секретов,
-- связи документ → документ/задача (идеи OntoShip/gitmark).
-- ============================================================================

ALTER TABLE public.workspace_documents
  ADD COLUMN IF NOT EXISTS title text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS doc_type text,
  ADD COLUMN IF NOT EXISTS doc_status text,
  ADD COLUMN IF NOT EXISTS trust text,
  ADD COLUMN IF NOT EXISTS stale_after date,
  ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS frontmatter jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS lint_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS error_code text;

CREATE TABLE IF NOT EXISTS public.workspace_document_findings (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  uuid        NOT NULL REFERENCES public.workspace_documents(id) ON DELETE CASCADE,
  workspace_id uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  code         text        NOT NULL,
  severity     text        NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  message      text        NOT NULL,
  line_no      int,
  section      text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_findings_document
  ON public.workspace_document_findings (document_id);
CREATE INDEX IF NOT EXISTS idx_doc_findings_workspace
  ON public.workspace_document_findings (workspace_id);
CREATE INDEX IF NOT EXISTS idx_doc_findings_doc_severity
  ON public.workspace_document_findings (document_id, severity);

CREATE TABLE IF NOT EXISTS public.workspace_doc_links (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  from_document_id uuid        NOT NULL REFERENCES public.workspace_documents(id) ON DELETE CASCADE,
  to_document_id   uuid        REFERENCES public.workspace_documents(id) ON DELETE SET NULL,
  to_task_id       uuid        REFERENCES public.tasks(id) ON DELETE SET NULL,
  target_kind      text        NOT NULL CHECK (target_kind IN ('doc', 'task', 'external', 'unknown')),
  target_ref       text        NOT NULL,
  relation_type    text        NOT NULL DEFAULT 'links_to',
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_links_from
  ON public.workspace_doc_links (from_document_id);
CREATE INDEX IF NOT EXISTS idx_doc_links_workspace
  ON public.workspace_doc_links (workspace_id);
CREATE INDEX IF NOT EXISTS idx_doc_links_to_doc
  ON public.workspace_doc_links (to_document_id)
  WHERE to_document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_doc_links_to_task
  ON public.workspace_doc_links (to_task_id)
  WHERE to_task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_doc_links_edge
  ON public.workspace_doc_links (from_document_id, target_kind, target_ref, relation_type);

ALTER TABLE public.workspace_document_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_doc_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS members_can_view_document_findings ON public.workspace_document_findings;
CREATE POLICY members_can_view_document_findings
  ON public.workspace_document_findings
  FOR SELECT TO authenticated
  USING (workspace_id IN (SELECT onitask_private.user_workspace_ids()));

DROP POLICY IF EXISTS members_can_view_doc_links ON public.workspace_doc_links;
CREATE POLICY members_can_view_doc_links
  ON public.workspace_doc_links
  FOR SELECT TO authenticated
  USING (workspace_id IN (SELECT onitask_private.user_workspace_ids()));

REVOKE ALL ON TABLE public.workspace_document_findings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.workspace_doc_links FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.workspace_document_findings TO authenticated;
GRANT SELECT ON TABLE public.workspace_doc_links TO authenticated;
GRANT ALL ON TABLE public.workspace_document_findings TO service_role;
GRANT ALL ON TABLE public.workspace_doc_links TO service_role;

COMMENT ON TABLE public.workspace_document_findings IS
  'Находки линта/сканера документов (OntoShip-идеи); сырые значения секретов не хранятся.';
COMMENT ON TABLE public.workspace_doc_links IS
  'Связи markdown-документов: ссылки на другие документы и упоминания задач.';
