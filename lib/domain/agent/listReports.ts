// lib/domain/agent/listReports.ts
// MCP/assistant tool list_reports: встроенные шаблоны + сохранённые отчёты
// workspace (без данных выполнения). Private-отчёты видны только создателю и
// owner/admin.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { internalError, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import { listBuiltinTemplates } from '../../../src/lib/server/reporting/templates';
import { canViewReport, type ReportVisibility } from './saveReport';

export interface ReportListItem {
  id: string;
  name: string;
  description: string | null;
  visibility: ReportVisibility;
  version: number;
  created_by: string | null;
  updated_at: string | null;
}

export interface ListReportsResult {
  builtin_templates: Array<{
    id: string;
    name: string;
    description: string;
    definition?: unknown;
  }>;
  reports: ReportListItem[];
}

export interface ListReportsParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
}

export async function listReports(
  params: ListReportsParams,
): Promise<DomainResult<ListReportsResult>> {
  try {
    const supabase = getSupabaseClient() as any;
    const actorWorkerId = params.actor_worker_id ?? params.key.keyOwnerWorkerId ?? null;
    const { data, error } = await supabase
      .from('report_definitions')
      .select('id, name, description, visibility, version, created_by, updated_at')
      .eq('workspace_id', params.key.workspaceId)
      .eq('is_archived', false)
      .order('updated_at', { ascending: false })
      .limit(100);
    if (error) {
      console.error('listReports: query error', error);
      throw internalError('Failed to list reports.');
    }
    const reports: ReportListItem[] = ((data ?? []) as Array<Record<string, unknown>>)
      .filter((row) =>
        canViewReport(params.key.keyOwnerRole ?? null, actorWorkerId, {
          visibility: (row.visibility as string | null) ?? null,
          created_by: (row.created_by as string | null) ?? null,
        }),
      )
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        description: typeof row.description === 'string' ? row.description : null,
        visibility: row.visibility === 'private' ? 'private' : 'workspace',
        version: typeof row.version === 'number' ? row.version : 1,
        created_by: typeof row.created_by === 'string' ? row.created_by : null,
        updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
      }));
    return { success: true, builtin_templates: listBuiltinTemplates(), reports };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('listReports: unexpected error', error);
    throw internalError('Failed to list reports.');
  }
}
