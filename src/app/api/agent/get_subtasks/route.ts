// POST /api/agent/get_subtasks — SUB-01, read-only (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { getSubtasks } from '@core/domain/agent/getSubtasks';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'get_subtasks', (ctx, body) =>
    getSubtasks({
      key: ctx,
      agentName: ctx.agentName,
      task_id: body.task_id as string,
    })
  );
}
