// lib/domain/agent/getAgentStatus.ts
// get_agent_status — read-only снимок дневной квоты мутаций.
//
// Считает остаток ТЕМ ЖЕ RPC, что и проверка перед мутацией
// (check_and_decrement_quota с p_cost = 0), поэтому агент не увидит остаток,
// расходящийся с тем, что реально откажет. В agent_events не пишет — как и
// остальные read-only инструменты.

import { readAgentQuota, quotaResetAtUtc } from '../../shared/mcpAuth';
import type {
  GetAgentStatusParams,
  GetAgentStatusResult,
  DomainResult,
} from '../../shared/types';

/**
 * Инструменты, расходующие дневную квоту. Должен совпадать со списком в
 * check_and_decrement_quota (миграция 157) — при добавлении мутации имя
 * вносится в оба места.
 */
export const QUOTA_COUNTED_TOOLS = [
  'create_task',
  'move_task',
  'escalate_task',
  'handoff_task',
  'update_task',
  'create_subtask',
  'delete_task',
  'add_relation',
  'remove_relation',
] as const;

export async function getAgentStatus(
  params: GetAgentStatusParams,
): Promise<DomainResult<GetAgentStatusResult>> {
  const { key, agentName } = params;

  const snapshot = await readAgentQuota(key.workspaceId, agentName);

  return {
    success: true,
    agent_name: agentName,
    quota: {
      used: snapshot.used,
      max: snapshot.max,
      remaining: snapshot.remaining,
      resets_at: quotaResetAtUtc().toISOString(),
      exhausted: !snapshot.success || snapshot.remaining <= 0,
    },
    counted_tools: [...QUOTA_COUNTED_TOOLS],
  };
}
