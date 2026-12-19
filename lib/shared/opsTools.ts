// lib/shared/opsTools.ts
// Arch 0.9 Stage 4 (MCP contract 02): tool cores shared by the Ops REST routes
// (thin wrappers via handleOpsRequest) and the native MCP POST /mcp dispatch
// (parity B: MCP = domain + ops tools). Validation → quota (lease only,
// fail-closed) → ops_* RPC (062). Identity is OpsRequestContext — always
// resolved from the key (INV 9 / ADR R2); body agent_name may only assert.

import {
  requireUuid,
  requireString,
  opsQuota,
  callOpsRpc,
  OpsApiError,
  type OpsRequestContext,
} from './opsTransport';
import { getSupabaseClient, resolveAgentWorkerId } from './mcpAuth';
import { stampTaskMoveActor } from './taskMoveActor';
import {
  validateAttachments,
  uploadAttachmentToStorage,
  AttachmentValidationError,
  type AttachmentMeta,
} from './attachments';

// ============================================================================
// ops_lease — POST /api/agent/ops/lease (01 §1) / MCP contract 02
// ============================================================================

export async function opsLeaseCore(
  ctx: OpsRequestContext,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const runtimeId = requireUuid(body.runtime_id, 'runtime_id');

  // limit: optional, default 1, max 1 (RPC enforces too — validate early for 400)
  if (body.limit !== undefined && body.limit !== 1) {
    throw new OpsApiError(400, 'invalid_request', 'lease limit must be 1 (0.9).');
  }

  await opsQuota(ctx.workspaceId, ctx.agentName);

  const result = await callOpsRpc('ops_lease', {
    p_workspace_id: ctx.workspaceId,
    p_agent_name: ctx.agentName,
    p_runtime_id: runtimeId,
    p_limit: 1,
  });

  // Актор перемещения (HIST-ACTOR): ops_lease переводит задачу в
  // in_progress — job.task_version это версия ПОСЛЕ перемещения.
  const job = (result?.job ?? {}) as { task_id?: string; task_version?: number };
  if (job.task_id && typeof job.task_version === 'number') {
    await stampTaskMoveActor(getSupabaseClient(), {
      taskId: job.task_id,
      taskVersion: job.task_version,
      actorWorkerId: await resolveAgentWorkerId(ctx.agentName, ctx.workspaceId),
      source: 'ops_lease',
    });
  }

  return result;
}

// ============================================================================
// ops_heartbeat — POST …/executions/{id}/heartbeat (01 §2)
// ============================================================================

export async function opsHeartbeatCore(
  _ctx: OpsRequestContext,
  executionId: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const execution = requireUuid(executionId, 'execution_id');
  const runtimeId = requireUuid(body.runtime_id, 'runtime_id');

  return callOpsRpc('ops_heartbeat', {
    p_execution_id: execution,
    p_runtime_id: runtimeId,
  });
}

// ============================================================================
// ops_terminal — POST …/executions/{id}/terminal (01 §3)
// Fenced agent completion: review | escalate | handoff. Never move_task (INV 4).
// ============================================================================

const TERMINAL_OUTCOMES = new Set(['review', 'escalate', 'handoff']);

/**
 * FILE-01: загрузить attachments агента в Storage + task_attachments,
 * вернуть манифест для metadata. Идемпотентность: при retry ops_terminal
 * (version_conflict) файлы уже привязаны к execution_id → повторный upload
 * пропускается по имени файла.
 */
async function persistTerminalAttachments(
  ctx: OpsRequestContext,
  executionId: string,
  body: Record<string, unknown>
): Promise<AttachmentMeta[]> {
  const raw = body.attachments;
  if (raw === undefined || raw === null) return [];

  let inputs;
  try {
    inputs = validateAttachments(raw);
  } catch (err) {
    if (err instanceof AttachmentValidationError) {
      throw new OpsApiError(400, 'invalid_request', err.message);
    }
    throw err;
  }
  if (inputs.length === 0) return [];

  const supabase = getSupabaseClient();
  const taskId = requireUuid(body.task_id, 'task_id');

  // Авторство вложения (с 2026-12-10): без uploaded_by агент не мог удалить
  // собственную задачу — delete_task считает NULL чужим. Воркер агента уже
  // существует (его создаёт каждый аутентифицированный вызов), поэтому здесь
  // только резолвим id; ошибка резолва даёт null — fail-closed на стороне
  // delete_task, а не падение уже выполненного терминала.
  const uploadedBy = await resolveAgentWorkerId(ctx.agentName, ctx.workspaceId);

  // Уже загруженные для этого execution (retry) — пропускаем по имени
  const { data: existing } = await supabase
    .from('task_attachments')
    .select('filename')
    .eq('execution_id', executionId);
  const existingNames = new Set(
    (existing ?? []).map((r) => r.filename as string)
  );

  const manifest: AttachmentMeta[] = [];
  for (const input of inputs) {
    if (existingNames.has(input.filename)) continue;
    const meta = await uploadAttachmentToStorage({
      supabase,
      workspaceId: ctx.workspaceId,
      taskId,
      executionId,
      filename: input.filename,
      contentBase64: input.content_base64,
      source: 'mcp',
      authorType: 'agent',
      uploadedBy,
    });
    manifest.push(meta);
  }
  return manifest;
}

export async function opsTerminalCore(
  ctx: OpsRequestContext,
  executionId: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const execution = requireUuid(executionId, 'execution_id');
  const runtimeId = requireUuid(body.runtime_id, 'runtime_id');
  const taskId = requireUuid(body.task_id, 'task_id');

  if (
    typeof body.task_version !== 'number' ||
    !Number.isInteger(body.task_version)
  ) {
    throw new OpsApiError(400, 'invalid_request', "'task_version' must be an integer.");
  }

  if (typeof body.outcome !== 'string' || !TERMINAL_OUTCOMES.has(body.outcome)) {
    throw new OpsApiError(
      400,
      'invalid_request',
      "'outcome' must be one of: review, escalate, handoff."
    );
  }

  const summary =
    body.summary === undefined || body.summary === null
      ? null
      : requireString(body.summary, 'summary');

  const metadata =
    body.metadata === undefined || body.metadata === null
      ? {}
      : body.metadata;
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new OpsApiError(400, 'invalid_request', "'metadata' must be an object.");
  }

  const nextOwner =
    body.next_owner === undefined || body.next_owner === null
      ? null
      : requireString(body.next_owner, 'next_owner');

  // FILE-01: attachments агента → Storage + task_attachments + манифест в metadata
  const attachmentManifest = await persistTerminalAttachments(
    ctx,
    execution,
    body
  );
  const finalMetadata = { ...(metadata as Record<string, unknown>) };
  if (attachmentManifest.length > 0) {
    finalMetadata.attachments = attachmentManifest;
  }

  const result = await callOpsRpc('ops_terminal', {
    p_execution_id: execution,
    p_runtime_id: runtimeId,
    p_task_id: taskId,
    p_task_version: body.task_version,
    p_outcome: body.outcome,
    p_summary: summary,
    p_metadata: finalMetadata,
    p_next_owner: nextOwner,
  });

  // Актор перемещения (HIST-ACTOR): колонку меняет только outcome='review'
  // (escalate/handoff колонку не трогают — тогда строки истории нет и
  // простановка станет no-op). Версия после перемещения = переданная в
  // p_task_version + 1: RPC проверяет CAS по этой версии, а
  // bump_task_version инкрементит ровно на 1.
  if (body.outcome === 'review') {
    await stampTaskMoveActor(getSupabaseClient(), {
      taskId,
      taskVersion: (body.task_version as number) + 1,
      actorWorkerId: await resolveAgentWorkerId(ctx.agentName, ctx.workspaceId),
      source: 'ops_terminal',
    });
  }

  return result;
}

// ============================================================================
// ops_ack — POST …/executions/{id}/ack (01 §4)
// Strict 0.9: ack requires a preceding ops_terminal (409 terminal_required from RPC).
// ============================================================================

export async function opsAckCore(
  _ctx: OpsRequestContext,
  executionId: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const execution = requireUuid(executionId, 'execution_id');
  const runtimeId = requireUuid(body.runtime_id, 'runtime_id');
  const receipt = requireString(body.receipt, 'receipt');

  return callOpsRpc('ops_ack', {
    p_execution_id: execution,
    p_runtime_id: runtimeId,
    p_receipt: receipt,
  });
}

// ============================================================================
// ops_nack — POST …/executions/{id}/nack (01 §4)
// Delivery/accept failure, not business terminal. unsupported_task → escalate;
// otherwise requeue under max_attempts (RPC 062 implements the policy).
// ============================================================================

const NACK_REASONS = new Set([
  'unsupported_task',
  'runtime_busy',
  'dependency_unavailable',
  'transient_error',
  'other',
]);

export async function opsNackCore(
  _ctx: OpsRequestContext,
  executionId: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const execution = requireUuid(executionId, 'execution_id');
  const runtimeId = requireUuid(body.runtime_id, 'runtime_id');
  const receipt = requireString(body.receipt, 'receipt');

  if (typeof body.reason !== 'string' || !NACK_REASONS.has(body.reason)) {
    throw new OpsApiError(
      400,
      'invalid_request',
      "'reason' must be one of: unsupported_task, runtime_busy, dependency_unavailable, transient_error, other."
    );
  }

  const detail =
    body.detail === undefined || body.detail === null
      ? null
      : requireString(body.detail, 'detail');

  return callOpsRpc('ops_nack', {
    p_execution_id: execution,
    p_runtime_id: runtimeId,
    p_receipt: receipt,
    p_reason: body.reason,
    p_detail: detail,
  });
}
