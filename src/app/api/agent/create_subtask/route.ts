// POST /api/agent/create_subtask — SUB-01 (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { createSubtask } from '@core/domain/agent/createSubtask';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'create_subtask', (ctx, body) =>
    createSubtask({
      key: ctx,
      agentName: ctx.agentName,
      parent_task_id: body.parent_task_id as string,
      title: body.title as string,
      description: body.description as string | undefined,
      assignee: body.assignee as string | undefined,
      deadline: body.deadline as string | undefined,
    })
  );
}
