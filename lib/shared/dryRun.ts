// lib/shared/dryRun.ts
// Инструменты MCP, поддерживающие dry_run: валидация и предпросмотр без записи.

export const DRY_RUN_TOOL_NAMES = [
  'create_task',
  'update_task',
  'create_tasks',
  'update_tasks',
  'move_task',
  'delete_task',
  'escalate_task',
  'handoff_task',
  'add_relation',
  'remove_relation',
  'add_comment',
] as const;

export type DryRunToolName = (typeof DRY_RUN_TOOL_NAMES)[number];

export const DRY_RUN_SUPPORTED_TOOLS: ReadonlySet<string> = new Set<string>(
  DRY_RUN_TOOL_NAMES,
);
