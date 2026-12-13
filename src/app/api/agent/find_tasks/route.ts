// POST /api/agent/find_tasks — поиск задач доски (REST transport, read-only)

import { handleAgentRequest } from '@core/shared/transport';
import { findTasks } from '@core/domain/agent/findTasks';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'find_tasks', (ctx, body) =>
    findTasks({
      key: ctx,
      agentName: ctx.agentName,
      query: body.query as string,
      include_subtasks: body.include_subtasks as boolean | undefined,
      column: body.column as never,
      limit: body.limit as number | undefined,
      cursor: body.cursor as string | undefined,
      fields: body.fields as string[] | undefined,
    })
  );
}
