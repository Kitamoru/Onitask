// POST /api/agent/complete_subtask — SUB-01 (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { completeSubtask } from '@core/domain/agent/completeSubtask';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'complete_subtask', (ctx, body) =>
    completeSubtask({
      key: ctx,
      agentName: ctx.agentName,
      task_id: body.task_id as string,
      version: body.version as number,
      result: body.result as string,
    })
  );
}
