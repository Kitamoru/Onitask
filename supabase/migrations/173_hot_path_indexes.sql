-- ============================================================================
-- 173_hot_path_indexes.sql
-- Индексы под горячие выборки (аудит нагрузки: docs/audit/load-implementation-plan.md).
--
-- Факты, снятые с боевой БД 2026-12-17:
--   * idx_workers_source_id (workspace_id, source_id) живёт как UNIQUE-ограничение
--     workers_workspace_id_source_id_key, но выборка «только по source_id» его не использует:
--     source_id не ведущий. Индекса с source_id ведущим нет — добавляем.
--   * idx_tasks_assigned_to_column — частичный (WHERE is_blocked = false), поэтому
--     выборка is_blocked = true (вьюха orphan_blockers) индекса не имеет.
--
-- Применено в проде 2026-12-17 управляющим SQL (вне apply_migration); журнал:
--   supabase_migrations.schema_migrations: '20261217090000' / '173_hot_path_indexes'.
--   Файл идемпотентен, повторное применение безопасно.
-- ============================================================================

SET lock_timeout = '5s';
SET statement_timeout = '120s';

CREATE INDEX IF NOT EXISTS idx_workers_source_id_active
  ON public.workers (source_id, is_active);

CREATE INDEX IF NOT EXISTS idx_tasks_blocked_workspace
  ON public.tasks (workspace_id)
  WHERE is_blocked = true;

ANALYZE public.workers;
ANALYZE public.tasks;
