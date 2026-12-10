// POST /api/agent/get_tasks_by_column — MCP Contract v0.8.0 §4.6 (REST transport)

import { handleAgentRequest } from '@core/shared/transport';
import { getTasksByColumn } from '@core/domain/agent/getTasksByColumn';

export async function POST(req: Request) {
  return handleAgentRequest(req, 'get_tasks_by_column', (ctx, body) =>
    getTasksByColumn({
      key: ctx,
      agentName: ctx.agentName,
      column: body.column as never,
      limit: body.limit as number | undefined,
      assigned_to_me: body.assigned_to_me as boolean | undefined,
      sort_by_blocking_value: body.sort_by_blocking_value as boolean | undefined,
      cursor: body.cursor as string | undefined,
      fields: body.fields as string[] | undefined,
    })
  );
}