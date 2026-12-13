// lib/shared/transport.ts
// Shared plumbing for REST /api/agent/* routes (contract v0.8.0 §2.2).
// Pattern: bearer → assertAgentRequest → ensure worker (INV-04) → domain service → envelope.
// DomainError → { error: { code, type, message } } with HTTP status = code.

import {
  assertAgentRequest,
  bearerFromHeaders,
  resolveAgentWorkerId,
} from './mcpAuth';
import { toDomainError } from './errors';
import { runIdempotentTool } from './idempotency';
import { recordToolUsage } from './toolUsage';
import {
  maxRequestBodyBytes,
  declaredBodySize,
  payloadTooLarge,
  byteLength,
} from './requestLimits';
import type { AgentRequestContext } from './mcpAuth';

export interface AgentRequestBody {
  workspace_id?: string;
  agent_name?: string;
  [key: string]: unknown;
}

/**
 * Run a domain service behind the 4 security checks and serialize the result.
 */
export async function handleAgentRequest<T>(
  req: Request,
  toolName: string,
  service: (
    ctx: AgentRequestContext,
    body: AgentRequestBody
  ) => Promise<T>
): Promise<Response> {
  try {
    const rawKey = bearerFromHeaders(req.headers);

    // Лимит размера тела (contract §2.4) — тот же, что на MCP-транспорте:
    // слишком большой запрос отклоняется до разбора JSON (413).
    const maxBytes = maxRequestBodyBytes();
    const declared = declaredBodySize(req.headers);
    if (declared !== null && declared > maxBytes) {
      throw payloadTooLarge(maxBytes);
    }
    const rawBody = await req.text();
    if (byteLength(rawBody) > maxBytes) {
      throw payloadTooLarge(maxBytes);
    }

    let body: AgentRequestBody = {};
    try {
      body = rawBody.length
        ? (JSON.parse(rawBody) as AgentRequestBody)
        : {};
    } catch {
      body = {}; // empty body allowed for tools without params beyond auth
    }

    const ctx = await assertAgentRequest({
      rawKey,
      body,
      toolName,
    });

    // INV-04 zero-config onboarding (mirrors POST /api/mcp): the worker of an
    // authenticated agent must exist from its very first call. Fail-open —
    // onboarding failure is logged but never fails the request itself.
    try {
      await resolveAgentWorkerId(ctx.agentName, ctx.workspaceId);
    } catch (onboardingErr) {
      console.error('agent worker onboarding failed:', onboardingErr);
    }

    const startedAt = Date.now();
    try {
      // Идемпотентность (MCP §4.13) — тот же контракт, что на MCP-транспорте.
      const { result } = await runIdempotentTool({
        workspaceId: ctx.workspaceId,
        agentName: ctx.agentName,
        tool: toolName,
        args: body,
        run: () => service(ctx, body),
      });
      return Response.json(result, { status: 200 });
    } finally {
      // Журнал вызовов (миграция 156): одна строка на каждый вызов, включая
      // read-only и упавшие — пишем в finally, чтобы поймать и их.
      // duration_ms (миграция 170) — сколько занял вызов.
      await recordToolUsage({
        workspaceId: ctx.workspaceId,
        agentName: ctx.agentName,
        tool: toolName,
        transport: 'rest',
        duration_ms: Date.now() - startedAt,
      });
    }
  } catch (err) {
    const domainErr = toDomainError(err);
    // 429 — клиенту сказано, когда повторить: заголовок Retry-After
    // (contract §6).
    const headers: Record<string, string> = {};
    if (domainErr.code === 429) {
      headers['Retry-After'] = String(domainErr.retryAfterSeconds ?? 60);
    }
    return Response.json(
      { success: false, error: domainErr.toBody() },
      { status: domainErr.code, headers }
    );
  }
}