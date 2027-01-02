// lib/domain/agent/enrichmentPolicy.ts
// Политика обогащения задач, создаваемых MCP-агентом (ТР 2027-01-02,
// docs/tech-solutions/2027-01-02-agent-created-enrichment-policy.md).
//
// Решения пользователя 2027-01-02:
//   1) батч create_tasks (N>1) вне inbox без исполнителя — skip;
//   2) одиночный create_task вне inbox без исполнителя — light;
//   3) inbox-задача агента (без явного column) — skip до назначения человека;
//   4) при назначении человека-исполнителя light/skip апгрейдится до standard
//      (SQL-триггер миграции 228).

export const VALID_AGENT_ENRICHMENT = ['standard', 'light', 'skip'] as const;
export type AgentEnrichmentStrategy = (typeof VALID_AGENT_ENRICHMENT)[number];

export interface ResolveAgentEnrichmentInput {
  /** Явный override из параметра enrichment (если валиден). */
  explicit?: AgentEnrichmentStrategy | null;
  isInbox: boolean;
  /** workers.type назначенного исполнителя: 'human' | 'agent' | иной/нет. */
  assignedWorkerType?: string | null;
  /** Размер пакета create_tasks (для create_task = 1). */
  batchSize?: number;
}

export function resolveAgentTaskEnrichment(input: ResolveAgentEnrichmentInput): AgentEnrichmentStrategy {
  // ADR-2026-09-29: задачи с исполнителем-агентом не обогащаем — даже при явном override.
  if (input.assignedWorkerType === 'agent') return 'skip';

  if (input.explicit && (VALID_AGENT_ENRICHMENT as readonly string[]).includes(input.explicit)) {
    return input.explicit;
  }

  // Человек-исполнитель: полное обогащение (job появится при выходе из inbox, если он там).
  if (input.assignedWorkerType === 'human') return 'standard';

  // Inbox-черновик агента: не тратим ресурсы до назначения/выхода из inbox.
  if (input.isInbox) return 'skip';

  // Батч create_tasks (2..50) без исполнителя — нулевой расход, без всплеска priority=100.
  if ((input.batchSize ?? 1) > 1) return 'skip';

  // Одиночная agent-created задача вне inbox без исполнителя — лёгкое обогащение (CW/tags).
  return 'light';
}
