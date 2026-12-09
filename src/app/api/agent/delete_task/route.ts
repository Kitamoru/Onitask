// POST /api/agent/delete_task — необратимое удаление задачи (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { deleteTask } from '@core/domain/agent/deleteTask';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'delete_task', (ctx, body) =>
    deleteTask({
      key: ctx,
      agentName: ctx.agentName,
      task_id: body.task_id as string,
      version: body.version as number,
    })
  );
}
