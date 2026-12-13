// lib/shared/toolUsage.ts
// Журнал вызовов агентских инструментов (таблица agent_tool_usage, миграция 156).
//
// Одна строка на КАЖДЫЙ вызов инструмента — включая read-only, которые не
// оставляют следа в agent_events (туда пишутся только мутации). Запись
// делается из двух точек входа — MCP-роута и handleAgentRequest (REST), —
// сразу после успешной аутентификации, до диспатча: так считаются и
// read-only, и вызовы, упавшие позже в домене.

import { getSupabaseClient } from './mcpAuth';

export type AgentTransport = 'mcp' | 'rest';

export async function recordToolUsage(params: {
  workspaceId: string;
  agentName: string;
  tool: string;
  transport: AgentTransport;
  /** Сколько занял вызов, мс. null — неизвестно (вызов не измеряли). */
  duration_ms?: number | null;
}): Promise<void> {
  try {
    const supabase = getSupabaseClient();
    // Ждём ответа БД: fire-and-forget уже однажды «не долетел» с last_used_at,
    // и журнал молча оставался пустым.
    const { error } = await supabase.from('agent_tool_usage').insert({
      workspace_id: params.workspaceId,
      agent_name: params.agentName,
      tool: params.tool,
      transport: params.transport,
      duration_ms: params.duration_ms ?? null,
    });
    if (error) {
      // Журнал — best-effort: его недоступность не роняет вызов инструмента,
      // но молчать о потере нельзя (иначе «измерения нет» вместо «была ошибка»).
      console.error(
        `[toolUsage] insert failed: tool=${params.tool} agent=${params.agentName} workspace=${params.workspaceId} transport=${params.transport} error=${error.message}`
      );
    }
  } catch (err) {
    console.error('[toolUsage] insert threw:', err);
  }
}
