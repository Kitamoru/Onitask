// lib/domain/agent/saveReport.ts
// MCP/assistant tool save_report: сохранить/обновить определения отчёта в
// report_definitions (upsert по имени среди активных). Доступ: создатель или
// owner/admin; лимит 100 активных отчётов на workspace.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, forbidden, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import { validateReportDefinition, type ReportDefinition } from '../../../src/lib/server/reporting/definition';

export const MAX_ACTIVE_REPORTS = 100;

export type ReportVisibility = 'private' | 'workspace';

export interface SavedReportInfo {
  id: string;
  name: string;
  description: string | null;
  visibility: ReportVisibility;
  version: number;
  created_by: string | null;
  created_at: string | null;
  updated_at: string | null;
  updated: boolean;
}

export function canModifyReport(
  role: string | null | undefined,
  actorWorkerId: string | null,
  createdBy: string | null,
): boolean {
  if (role === 'owner' || role === 'admin') return true;
  return Boolean(actorWorkerId && createdBy && actorWorkerId === createdBy);
}

export function canViewReport(
  role: string | null | undefined,
  actorWorkerId: string | null,
  row: { visibility: string | null; created_by: string | null },
): boolean {
  if (row.visibility !== 'private') return true;
  if (role === 'owner' || role === 'admin') return true;
  return Boolean(actorWorkerId && row.created_by && actorWorkerId === row.created_by);
}

function parseReportName(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidParams('name must be a string.');
  const name = raw.trim();
  if (!name || name.length > 120) throw invalidParams('name must be 1..120 characters.');
  return name;
}

function parseDescription(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') throw invalidParams('description must be a string.');
  const text = raw.trim();
  if (text.length > 500) throw invalidParams('description must be at most 500 characters.');
  return text || null;
}

function parseVisibility(raw: unknown): ReportVisibility {
  if (raw === undefined || raw === null) return 'workspace';
  if (raw !== 'private' && raw !== 'workspace') {
    throw invalidParams('visibility must be private or workspace.');
  }
  return raw;
}

function mapSavedRow(row: Record<string, unknown>, updated: boolean): SavedReportInfo {
  return {
    id: String(row.id),
    name: String(row.name),
    description: typeof row.description === 'string' ? row.description : null,
    visibility: row.visibility === 'private' ? 'private' : 'workspace',
    version: typeof row.version === 'number' ? row.version : 1,
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    updated,
  };
}

function isUniqueViolation(error: unknown): boolean {
  const record = error as { code?: unknown; message?: unknown } | null;
  if (!record) return false;
  if (record.code === '23505') return true;
  return typeof record.message === 'string' && record.message.includes('23505');
}

const REPORT_SELECT = 'id, name, description, visibility, version, created_by, created_at, updated_at';

export interface SaveReportRecordInput {
  workspaceId: string;
  actorWorkerId: string | null;
  actorRole: string | null;
  name: unknown;
  description?: unknown;
  definition: unknown;
  visibility?: unknown;
}

export async function saveReportRecord(input: SaveReportRecordInput): Promise<SavedReportInfo> {
  const name = parseReportName(input.name);
  const description = parseDescription(input.description);
  const visibility = parseVisibility(input.visibility);
  const definitionResult = validateReportDefinition(input.definition);
  if (!definitionResult.ok) throw invalidParams(definitionResult.error);
  const definition: ReportDefinition = definitionResult.definition;
  const supabase = getSupabaseClient() as any;

  const { data: existingRows, error: listError } = await supabase
    .from('report_definitions')
    .select('id, name, description, visibility, created_by, version')
    .eq('workspace_id', input.workspaceId)
    .eq('is_archived', false);
  if (listError) {
    console.error('saveReport: list error', listError);
    throw internalError('Failed to load report definitions.');
  }
  const rows = (existingRows ?? []) as Array<Record<string, unknown>>;
  const existing =
    rows.find((row) => String(row.name ?? '').toLowerCase() === name.toLowerCase()) ?? null;

  if (existing) {
    if (!canModifyReport(input.actorRole, input.actorWorkerId, (existing.created_by as string | null) ?? null)) {
      throw forbidden('Report can be changed only by its creator or an owner/admin.');
    }
    const updatePayload: Record<string, unknown> = {
      name,
      definition,
      visibility,
      updated_by: input.actorWorkerId,
      version: Math.max(1, Number(existing.version ?? 1)) + 1,
    };
    if (description !== undefined) updatePayload.description = description;
    const { data: updated, error: updateError } = await supabase
      .from('report_definitions')
      .update(updatePayload)
      .eq('id', existing.id)
      .eq('workspace_id', input.workspaceId)
      .select(REPORT_SELECT)
      .single();
    if (updateError) {
      if (isUniqueViolation(updateError)) throw invalidParams('A report with this name already exists.');
      console.error('saveReport: update error', updateError);
      throw internalError('Failed to save report.');
    }
    return mapSavedRow(updated as Record<string, unknown>, true);
  }

  if (rows.length >= MAX_ACTIVE_REPORTS) {
    throw invalidParams('Report limit reached (max ' + MAX_ACTIVE_REPORTS + ' active reports per workspace).');
  }
  const { data: inserted, error: insertError } = await supabase
    .from('report_definitions')
    .insert({
      workspace_id: input.workspaceId,
      name,
      description: description ?? null,
      definition,
      visibility,
      created_by: input.actorWorkerId,
      updated_by: input.actorWorkerId,
    })
    .select(REPORT_SELECT)
    .single();
  if (insertError) {
    if (isUniqueViolation(insertError)) throw invalidParams('A report with this name already exists.');
    console.error('saveReport: insert error', insertError);
    throw internalError('Failed to save report.');
  }
  return mapSavedRow(inserted as Record<string, unknown>, false);
}

export interface SaveReportParams {
  key: AgentKeyContext;
  agentName?: string;
  name: unknown;
  description?: unknown;
  definition: unknown;
  visibility?: unknown;
  actor_worker_id?: string | null;
}

export async function saveReport(
  params: SaveReportParams,
): Promise<DomainResult<{ report: SavedReportInfo }>> {
  try {
    const report = await saveReportRecord({
      workspaceId: params.key.workspaceId,
      actorWorkerId: params.actor_worker_id ?? params.key.keyOwnerWorkerId ?? null,
      actorRole: params.key.keyOwnerRole ?? null,
      name: params.name,
      description: params.description,
      definition: params.definition,
      visibility: params.visibility,
    });
    return { success: true, report };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('saveReport: unexpected error', error);
    throw internalError('Failed to save report.');
  }
}
