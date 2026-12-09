// POST /api/agent/update_task — MCP Contract §4.10 (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { updateTask } from '@core/domain/agent/updateTask';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'update_task', (ctx, body) =>
    updateTask({
      key: ctx,
      agentName: ctx.agentName,
      task_id: body.task_id as string,
      version: body.version as number,
      title: body.title as string | undefined,
      description: body.description as string | undefined,
      priority: body.priority as
        | 'low'
        | 'medium'
        | 'high'
        | 'critical'
        | undefined,
      deadline: body.deadline as string | null | undefined,
      tags: body.tags as string[] | undefined,
      complexity: body.complexity as 1 | 2 | 3 | undefined,
      assignee: body.assignee as string | null | undefined,
    })
  );
}
