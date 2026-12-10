// POST /api/agent/get_task_context — MCP Contract v0.8.0 §4.7 (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { getTaskContext } from '@core/domain/agent/getTaskContext';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'get_task_context', (ctx, body) =>
    getTaskContext({
      key: ctx,
      agentName: ctx.agentName,
      task_id: body.task_id as string,
      include_workspace_context: body.include_workspace_context as
        | boolean
        | undefined,
      include_memory_summary: body.include_memory_summary as boolean | undefined,
      events_limit: body.events_limit as number | undefined,
      include_attachments: body.include_attachments as boolean | undefined,
      include_docs: body.include_docs as boolean | undefined,
    })
  );
}