// lib/domain/agent/getAgentStatus.ts
// get_agent_status — read-only снимок дневной квоты мутаций.
//
// Считает остаток ТЕМ ЖЕ RPC, что и проверка перед мутацией
// (check_and_decrement_quota с p_cost = 0), поэтому агент не увидит остаток,
// расходящийся с тем, что реально откажет. В agent_events не пишет — как и
// остальные read-only инструменты.

import { readAgentQuota } from '../../shared/mcpAuth';
import type {
  GetAgentStatusParams,
  GetAgentStatusResult,
  DomainResult,
} from '../../shared/types';

/**
 * Инструменты, расходующие дневную квоту. Должны совпадать со списками в
 * check_and_decrement_quota (миграция 160) — при добавлении мутации имя
 * вносится в оба места, иначе она снова станет безлимитной.
 *
 * 'create_subtask' из списка убран (инструмента больше нет), но в SQL-функции
 * он остался: вызовов кворотного tool'а не будет, поэтому список в базе безвреден.
 */
export const QUOTA_WORK_TOOLS = [
  'create_task',
  'create_tasks',
  'move_task',
  'escalate_task',
  'handoff_task',
  // ops_terminal пишет событие и расходует рабочий счётчик (миграция 163).
  // ops_lease квоту только проверяет, но события не пишет, поэтому здесь его нет.
  'ops_terminal',
] as const;

export const QUOTA_BOARD_TOOLS = [
  'update_task',
  'update_tasks',
  'delete_task',
  'add_relation',
  'remove_relation',
  'attach_task_file',
  'update_doc_section',
] as const;

export const QUOTA_COUNTED_TOOLS = [
  ...QUOTA_WORK_TOOLS,
  ...QUOTA_BOARD_TOOLS,
];

export async function getAgentStatus(
  params: GetAgentStatusParams,
): Promise<DomainResult<GetAgentStatusResult>> {
  const { key, agentName } = params;

  const snapshot = await readAgentQuota(key.workspaceId, agentName);

  return {
    success: true,
    agent_name: agentName,
    // Оба счётчика всегда: агент должен видеть, какой из них исчерпан.
    quota: {
      work: snapshot.work,
      board: snapshot.board,
      resets_at: snapshot.resets_at,
    },
    counted_tools: {
      work: [...QUOTA_WORK_TOOLS],
      board: [...QUOTA_BOARD_TOOLS],
    },
  };
}
