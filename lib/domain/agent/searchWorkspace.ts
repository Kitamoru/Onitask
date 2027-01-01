// lib/domain/agent/searchWorkspace.ts
// Единый поиск по workspace: задачи (лексика + семантика + RRF), комментарии
// (RPC search_task_comments), база знаний (search_docs) и имена вложений.
// Частичная деградация: ошибка одного источника не роняет остальные —
// возвращаем то, что доступно, с warnings.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { invalidParams, internalError, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext, AgentRequestContext } from '../../shared/mcpAuth';
import { parseTaskFilters } from '../../taskFilters';
import { searchTasksServer } from '@/lib/server/search/tasksSearch';
import { searchDocs } from './searchDocs';

const SEARCH_ENTITIES = ['tasks', 'comments', 'docs', 'attachments'] as const;
type SearchEntity = (typeof SEARCH_ENTITIES)[number];

const ENTITY_ORDER: Record<SearchEntity, number> = {
  tasks: 0,
  comments: 1,
  docs: 2,
  attachments: 3,
};

export interface SearchWorkspaceItem {
  entity: 'task' | 'comment' | 'doc' | 'attachment';
  id: string;
  title: string;
  snippet: string | null;
  score: number;
  task_id?: string | null;
  full_id?: string | null;
  column?: string | null;
  priority?: string | null;
  source?: string | null;
  author_name?: string | null;
  created_at?: string | null;
  document_id?: string;
  section?: string | null;
  filename?: string;
  mime_type?: string;
  size_bytes?: number;
}

export interface SearchWorkspaceResult {
  items: SearchWorkspaceItem[];
  counts_by_entity: Record<string, number>;
  truncated: boolean;
  warnings: string[];
}

export interface SearchWorkspaceParams {
  key: AgentKeyContext;
  agentName?: string;
  query?: unknown;
  entities?: unknown;
  filters?: unknown;
  limit?: unknown;
}

type RawItem = Omit<SearchWorkspaceItem, 'score'>;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => '\\' + match);
}

export async function searchWorkspace(
  params: SearchWorkspaceParams,
): Promise<DomainResult<SearchWorkspaceResult>> {
  try {
    const queryRaw = params.query === undefined || params.query === null ? '' : params.query;
    if (typeof queryRaw !== 'string') throw invalidParams('query must be a string.');
    const query = queryRaw.trim();
    if (query.length > 200) throw invalidParams('query is too long (max 200 characters).');

    let entities: SearchEntity[] = [...SEARCH_ENTITIES];
    if (params.entities !== undefined && params.entities !== null) {
      if (
        !Array.isArray(params.entities) ||
        params.entities.length === 0 ||
        params.entities.length > SEARCH_ENTITIES.length
      ) {
        throw invalidParams('entities must be a non-empty array of tasks|comments|docs|attachments.');
      }
      const selected: SearchEntity[] = [];
      for (const raw of params.entities) {
        if (typeof raw !== 'string' || !(SEARCH_ENTITIES as readonly string[]).includes(raw)) {
          throw invalidParams(
            'entities: unknown entity "' +
              String(raw) +
              '". Allowed: tasks, comments, docs, attachments.',
          );
        }
        if (!selected.includes(raw as SearchEntity)) selected.push(raw as SearchEntity);
      }
      entities = selected;
    }

    let limit = 15;
    if (params.limit !== undefined && params.limit !== null) {
      if (
        typeof params.limit !== 'number' ||
        !Number.isInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > 30
      ) {
        throw invalidParams('limit must be an integer between 1 and 30.');
      }
      limit = params.limit;
    }

    const parsedFilters = parseTaskFilters(params.filters);
    if (!parsedFilters.ok) throw invalidParams(parsedFilters.error);
    if (!query && !parsedFilters.active) {
      throw invalidParams('Provide query or task filters.');
    }

    const supabase = getSupabaseClient() as any;
    const workspaceId = params.key.workspaceId;
    const warnings = new Set<string>();

    const loadTasks = async (): Promise<RawItem[]> => {
      const result = await searchTasksServer({
        supabase,
        workspaceIds: [workspaceId],
        query,
        mode: 'both',
        limit,
        filters: params.filters,
        profileId: null,
        displayName: null,
        semanticTimeoutMs: 7000,
      });
      if (!result.ok) {
        warnings.add('tasks_unavailable');
        return [];
      }
      for (const warning of result.warnings) warnings.add(warning);
      return result.items.map((item) => ({
        entity: 'task' as const,
        id: String(item.id),
        task_id: String(item.id),
        full_id:
          typeof item.prefix === 'string' && typeof item.task_number === 'number'
            ? item.prefix + '-' + item.task_number
            : null,
        title: typeof item.title === 'string' ? item.title : '',
        snippet: null,
        column: typeof item.column === 'string' ? item.column : null,
        priority: typeof item.priority === 'string' ? item.priority : null,
        source:
          typeof item.source === 'string'
            ? item.source
            : typeof item.channel === 'string'
              ? item.channel
              : null,
      }));
    };

    const loadComments = async (): Promise<RawItem[]> => {
      if (!query) return [];
      const { data, error } = await supabase.rpc('search_task_comments', {
        p_workspace_id: workspaceId,
        p_query: query,
        p_limit: limit,
      });
      if (error) {
        console.error('searchWorkspace: comments rpc error', error);
        warnings.add('comments_unavailable');
        return [];
      }
      return ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        entity: 'comment' as const,
        id: String(row.comment_id),
        task_id: row.task_id ? String(row.task_id) : null,
        full_id: typeof row.full_id === 'string' ? row.full_id : null,
        title: typeof row.task_title === 'string' ? row.task_title : '',
        snippet: typeof row.snippet === 'string' ? row.snippet.slice(0, 200) : null,
        author_name: typeof row.author_name === 'string' ? row.author_name : null,
        created_at: typeof row.created_at === 'string' ? row.created_at : null,
      }));
    };

    const loadDocs = async (): Promise<RawItem[]> => {
      if (!query) return [];
      const requestKey = {
        ...params.key,
        agentName: params.agentName ?? params.key.keyAgentName,
      } as AgentRequestContext;
      const result = await searchDocs({
        key: requestKey,
        agentName: params.agentName,
        query,
        limit,
      });
      const seen = new Set<string>();
      const items: RawItem[] = [];
      for (const item of result.items) {
        if (seen.has(item.document_id)) continue;
        seen.add(item.document_id);
        items.push({
          entity: 'doc' as const,
          id: item.document_id,
          document_id: item.document_id,
          title: item.title || item.filename,
          section: item.section ?? null,
          snippet: typeof item.snippet === 'string' ? item.snippet.slice(0, 200) : null,
        });
      }
      return items;
    };

    const loadAttachments = async (): Promise<RawItem[]> => {
      if (!query) return [];
      const pattern = '%' + escapeLikePattern(query) + '%';
      const { data, error } = await supabase
        .from('task_attachments')
        .select('id, task_id, filename, mime_type, size_bytes')
        .eq('workspace_id', workspaceId)
        .ilike('filename', pattern)
        .limit(limit);
      if (error) {
        console.error('searchWorkspace: attachments query error', error);
        warnings.add('attachments_unavailable');
        return [];
      }
      const rows = (data ?? []) as Array<Record<string, unknown>>;
      if (rows.length === 0) return [];
      const taskIds = [...new Set(rows.map((row) => String(row.task_id)))];
      const { data: taskRows, error: taskError } = await supabase
        .from('tasks')
        .select('id, title, full_id, task_number')
        .eq('workspace_id', workspaceId)
        .in('id', taskIds);
      if (taskError) {
        console.error('searchWorkspace: attachment tasks query error', taskError);
        warnings.add('attachments_unavailable');
        return [];
      }
      const taskById = new Map<string, Record<string, unknown>>(
        ((taskRows ?? []) as Array<Record<string, unknown>>).map((row) => [String(row.id), row]),
      );
      const items: RawItem[] = [];
      for (const row of rows) {
        const taskId = String(row.task_id);
        const task = taskById.get(taskId);
        if (!task) continue;
        items.push({
          entity: 'attachment' as const,
          id: String(row.id),
          task_id: taskId,
          full_id: typeof task.full_id === 'string' ? task.full_id : null,
          title: typeof task.title === 'string' ? task.title : '',
          filename: String(row.filename ?? ''),
          mime_type: String(row.mime_type ?? ''),
          size_bytes: typeof row.size_bytes === 'number' ? row.size_bytes : Number(row.size_bytes ?? 0),
          snippet: null,
        });
      }
      return items;
    };

    const loaders: Record<SearchEntity, () => Promise<RawItem[]>> = {
      tasks: loadTasks,
      comments: loadComments,
      docs: loadDocs,
      attachments: loadAttachments,
    };

    const sourceResults = await Promise.all(
      entities.map(async (entity) => {
        try {
          return { entity, items: await loaders[entity]() };
        } catch (error) {
          if (error instanceof DomainError && error.type === 'invalid_params') throw error;
          console.error('searchWorkspace: source failed', entity, error);
          warnings.add(entity + '_unavailable');
          return { entity, items: [] as RawItem[] };
        }
      }),
    );

    const decorated: Array<{ item: SearchWorkspaceItem; order: number; index: number }> = [];
    for (const source of sourceResults) {
      source.items.slice(0, limit).forEach((raw, index) => {
        decorated.push({
          item: { ...raw, score: Math.round((1 / (index + 1)) * 10000) / 10000 },
          order: ENTITY_ORDER[source.entity],
          index,
        });
      });
    }
    decorated.sort((a, b) => {
      if (b.item.score !== a.item.score) return b.item.score - a.item.score;
      if (a.order !== b.order) return a.order - b.order;
      return a.item.id.localeCompare(b.item.id);
    });
    const truncated = decorated.length > limit;
    const items: SearchWorkspaceItem[] = decorated.slice(0, limit).map((entry) => entry.item);
    const counts: Record<string, number> = {};
    for (const item of items) counts[item.entity] = (counts[item.entity] ?? 0) + 1;

    return {
      success: true,
      items,
      counts_by_entity: counts,
      truncated,
      warnings: [...warnings],
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('searchWorkspace: unexpected error', error);
    throw internalError('Failed to search workspace.');
  }
}
