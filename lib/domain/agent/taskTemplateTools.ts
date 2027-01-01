// lib/domain/agent/taskTemplateTools.ts
// Шаблоны задач с чек-листом (MCP + ассистент):
//   list_task_templates   — чтение (участники);
//   create_task_template  — создание/обновление (owner/admin);
//   apply_task_template   — создать задачу + подзадачи из шаблона (участники с
//                           правом создания задач; атомарный RPC create_task_from_template).
// SUB-01: ≤10 подзадач на задачу; reviewer_id подзадач = автор родителя (если
// человек); исполнитель подзадач не назначается.

import {
  getSupabaseClient,
  checkAndDecrementQuota,
  logAgentEvent,
} from '../../shared/mcpAuth';
import { requireAgentWorkerId } from '../../shared/agentTaskAccess';
import { invalidParams, internalError, forbidden, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';

const TEMPLATE_SELECT =
  'id, workspace_id, name, description, title, description_template, priority, tags, complexity, cognitive_weight, checklist, is_archived, created_by, updated_by, created_at, updated_at';
const MAX_CHECKLIST_ITEMS = 10;
const MAX_TEMPLATE_NAME = 120;
const MAX_TEMPLATE_DESCRIPTION = 500;
const MAX_TASK_TITLE = 500;
const MAX_TASK_DESCRIPTION = 20_000;
const MAX_TAGS = 50;
const MAX_TAG_LENGTH = 100;
const MAX_SUBTASK_DESCRIPTION = 5000;
const VALID_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
const VALID_COLUMNS = ['backlog', 'in_progress', 'review'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapTemplate(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    name: typeof row.name === 'string' ? row.name : '',
    description: typeof row.description === 'string' ? row.description : null,
    title: typeof row.title === 'string' ? row.title : '',
    description_template:
      typeof row.description_template === 'string' ? row.description_template : null,
    priority: typeof row.priority === 'string' ? row.priority : 'medium',
    tags: Array.isArray(row.tags) ? row.tags : [],
    complexity: typeof row.complexity === 'number' ? row.complexity : null,
    cognitive_weight: typeof row.cognitive_weight === 'number' ? row.cognitive_weight : 1,
    checklist: Array.isArray(row.checklist) ? row.checklist : [],
    is_archived: row.is_archived === true,
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    updated_by: typeof row.updated_by === 'string' ? row.updated_by : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
  };
}

export async function resolveTemplateAdminActor(
  supabase: any,
  key: AgentKeyContext,
  actorWorkerId?: string | null,
): Promise<{ workerId: string; isAssistant: boolean }> {
  const role = key.keyOwnerRole ?? null;
  if (role !== 'owner' && role !== 'admin') {
    throw forbidden('Only owner/admin can manage task templates and recurring tasks.');
  }
  const isAssistant = typeof actorWorkerId === 'string' && actorWorkerId.trim().length > 0;
  if (isAssistant) {
    const workerId = actorWorkerId!.trim();
    const { data: worker, error } = await supabase
      .from('workers')
      .select('id')
      .eq('id', workerId)
      .eq('workspace_id', key.workspaceId)
      .eq('type', 'human')
      .eq('is_active', true)
      .maybeSingle();
    if (error) {
      console.error('taskTemplateTools: actor lookup error', error);
      throw internalError('Failed to resolve the actor.');
    }
    if (!worker) {
      throw forbidden('Only an active owner/admin can manage task templates and recurring tasks.');
    }
    return { workerId, isAssistant: true };
  }
  if (!key.keyOwnerWorkerId) {
    throw forbidden('This action requires an active owner/admin of the API key.');
  }
  return { workerId: key.keyOwnerWorkerId, isAssistant: false };
}

function parseName(raw: unknown, required: boolean): string | undefined {
  if (raw === undefined && !required) return undefined;
  if (typeof raw !== 'string') throw invalidParams('name must be a string.');
  const name = raw.trim();
  if (!name || name.length > MAX_TEMPLATE_NAME) {
    throw invalidParams('name must be 1..' + MAX_TEMPLATE_NAME + ' characters.');
  }
  return name;
}

function parseOptionalText(
  raw: unknown,
  field: string,
  maxLength: number,
): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') throw invalidParams(field + ' must be a string or null.');
  const text = raw.trim();
  if (text.length > maxLength) {
    throw invalidParams(field + ' must be at most ' + maxLength + ' characters.');
  }
  return text || null;
}

function parseTitle(raw: unknown, required: boolean): string | undefined {
  if (raw === undefined && !required) return undefined;
  if (typeof raw !== 'string') throw invalidParams('title must be a string.');
  const title = raw.trim();
  if (!title || title.length > MAX_TASK_TITLE) {
    throw invalidParams('title must be 1..' + MAX_TASK_TITLE + ' characters.');
  }
  return title;
}

function parsePriority(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !(VALID_PRIORITIES as readonly string[]).includes(raw)) {
    throw invalidParams('priority must be low, medium, high or critical.');
  }
  return raw;
}

function parseTags(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_TAGS) {
    throw invalidParams('tags must be an array of up to ' + MAX_TAGS + ' strings.');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw invalidParams('tags must contain strings.');
    const tag = item.trim();
    if (!tag || tag.length > MAX_TAG_LENGTH) {
      throw invalidParams('each tag must be 1..' + MAX_TAG_LENGTH + ' characters.');
    }
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

function parseComplexity(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 3) {
    throw invalidParams('complexity must be 1, 2, 3 or null.');
  }
  return raw;
}

function parseCognitiveWeight(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 3) {
    throw invalidParams('cognitive_weight must be an integer between 0 and 3.');
  }
  return raw;
}

function parseChecklist(raw: unknown): Array<{ title: string; description?: string }> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_CHECKLIST_ITEMS) {
    throw invalidParams(
      'checklist must be an array of up to ' + MAX_CHECKLIST_ITEMS + ' items (SUB-01).',
    );
  }
  const out: Array<{ title: string; description?: string }> = [];
  for (const item of raw) {
    if (!isRecord(item)) throw invalidParams('checklist items must be objects.');
    for (const key of Object.keys(item)) {
      if (key !== 'title' && key !== 'description') {
        throw invalidParams('checklist item field "' + key + '" is not supported.');
      }
    }
    if (typeof item.title !== 'string') throw invalidParams('checklist item title must be a string.');
    const title = item.title.trim();
    if (!title || title.length > MAX_TASK_TITLE) {
      throw invalidParams('checklist item title must be 1..' + MAX_TASK_TITLE + ' characters.');
    }
    let description: string | undefined;
    if (item.description !== undefined && item.description !== null) {
      if (typeof item.description !== 'string') {
        throw invalidParams('checklist item description must be a string.');
      }
      const text = item.description.trim();
      if (text.length > MAX_SUBTASK_DESCRIPTION) {
        throw invalidParams(
          'checklist item description must be at most ' + MAX_SUBTASK_DESCRIPTION + ' characters.',
        );
      }
      if (text) description = text;
    }
    out.push({ title, ...(description ? { description } : {}) });
  }
  return out;
}

export interface ListTaskTemplatesParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
}

export async function listTaskTemplates(
  params: ListTaskTemplatesParams,
): Promise<DomainResult<{ templates: Array<Record<string, unknown>>; total: number }>> {
  try {
    const supabase = getSupabaseClient() as any;
    const { data, error } = await supabase
      .from('task_templates')
      .select(TEMPLATE_SELECT)
      .eq('workspace_id', params.key.workspaceId)
      .eq('is_archived', false)
      .order('updated_at', { ascending: false })
      .limit(100);
    if (error) {
      console.error('listTaskTemplates: query error', error);
      throw internalError('Failed to list task templates.');
    }
    const rows = ((data ?? []) as Array<Record<string, unknown>>).map(mapTemplate);
    const templates = rows.map((template) => ({
      ...template,
      checklist_count: Array.isArray(template.checklist) ? template.checklist.length : 0,
      checklist: undefined,
    }));
    return { success: true, templates, total: templates.length };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('listTaskTemplates: unexpected error', error);
    throw internalError('Failed to list task templates.');
  }
}

export interface CreateTaskTemplateParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
  template_id?: unknown;
  name?: unknown;
  description?: unknown;
  title?: unknown;
  description_template?: unknown;
  priority?: unknown;
  tags?: unknown;
  complexity?: unknown;
  cognitive_weight?: unknown;
  checklist?: unknown;
}

export async function createTaskTemplate(
  params: CreateTaskTemplateParams,
): Promise<DomainResult<{ template: Record<string, unknown>; updated: boolean }>> {
  try {
    const supabase = getSupabaseClient() as any;
    const actor = await resolveTemplateAdminActor(supabase, params.key, params.actor_worker_id);
    let templateId: string | null = null;
    if (params.template_id !== undefined && params.template_id !== null) {
      if (typeof params.template_id !== 'string' || !params.template_id.trim()) {
        throw invalidParams('template_id must be a non-empty string.');
      }
      templateId = params.template_id.trim();
    }
    const name = parseName(params.name, templateId === null);
    const description = parseOptionalText(params.description, 'description', MAX_TEMPLATE_DESCRIPTION);
    const title = parseTitle(params.title, templateId === null);
    const descriptionTemplate = parseOptionalText(
      params.description_template,
      'description_template',
      MAX_TASK_DESCRIPTION,
    );
    const priority = parsePriority(params.priority);
    const tags = parseTags(params.tags);
    const complexity = parseComplexity(params.complexity);
    const cognitiveWeight = parseCognitiveWeight(params.cognitive_weight);
    const checklist = parseChecklist(params.checklist);

    const { data: existingRows, error: listError } = await supabase
      .from('task_templates')
      .select('id, name')
      .eq('workspace_id', params.key.workspaceId)
      .eq('is_archived', false);
    if (listError) {
      console.error('createTaskTemplate: list error', listError);
      throw internalError('Failed to check task templates.');
    }
    const rows = (existingRows ?? []) as Array<Record<string, unknown>>;

    if (templateId) {
      const { data: current, error: loadError } = await supabase
        .from('task_templates')
        .select(TEMPLATE_SELECT)
        .eq('id', templateId)
        .eq('workspace_id', params.key.workspaceId)
        .eq('is_archived', false)
        .maybeSingle();
      if (loadError) {
        console.error('createTaskTemplate: load error', loadError);
        throw internalError('Failed to load task template.');
      }
      if (!current) throw invalidParams('Template not found.');
      if (name !== undefined) {
        const duplicate = rows.find(
          (row) =>
            String(row.id) !== templateId &&
            String(row.name ?? '').toLowerCase() === name.toLowerCase(),
        );
        if (duplicate) throw invalidParams('A template with this name already exists.');
      }
      const payload: Record<string, unknown> = { updated_by: actor.workerId };
      if (name !== undefined) payload.name = name;
      if (description !== undefined) payload.description = description;
      if (title !== undefined) payload.title = title;
      if (descriptionTemplate !== undefined) payload.description_template = descriptionTemplate;
      if (priority !== undefined) payload.priority = priority;
      if (tags !== undefined) payload.tags = tags;
      if (complexity !== undefined) payload.complexity = complexity;
      if (cognitiveWeight !== undefined) payload.cognitive_weight = cognitiveWeight;
      if (checklist !== undefined) payload.checklist = checklist;
      const { data: updated, error: updateError } = await supabase
        .from('task_templates')
        .update(payload)
        .eq('id', templateId)
        .eq('workspace_id', params.key.workspaceId)
        .select(TEMPLATE_SELECT)
        .maybeSingle();
      if (updateError) {
        if ((updateError as { code?: string }).code === '23505') {
          throw invalidParams('A template with this name already exists.');
        }
        console.error('createTaskTemplate: update error', updateError);
        throw internalError('Failed to update task template.');
      }
      if (!updated) throw invalidParams('Template not found.');
      return { success: true, template: mapTemplate(updated as Record<string, unknown>), updated: true };
    }

    if (rows.some((row) => String(row.name ?? '').toLowerCase() === (name ?? '').toLowerCase())) {
      throw invalidParams('A template with this name already exists.');
    }
    const { data: inserted, error: insertError } = await supabase
      .from('task_templates')
      .insert({
        workspace_id: params.key.workspaceId,
        name,
        description: description ?? null,
        title,
        description_template: descriptionTemplate ?? null,
        priority: priority ?? 'medium',
        tags: tags ?? [],
        complexity: complexity ?? null,
        cognitive_weight: cognitiveWeight ?? 1,
        checklist: checklist ?? [],
        created_by: actor.workerId,
        updated_by: actor.workerId,
      })
      .select(TEMPLATE_SELECT)
      .single();
    if (insertError) {
      if ((insertError as { code?: string }).code === '23505') {
        throw invalidParams('A template with this name already exists.');
      }
      console.error('createTaskTemplate: insert error', insertError);
      throw internalError('Failed to create task template.');
    }
    return { success: true, template: mapTemplate(inserted as Record<string, unknown>), updated: false };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('createTaskTemplate: unexpected error', error);
    throw internalError('Failed to save task template.');
  }
}

export interface ApplyTaskTemplateParams {
  key: AgentKeyContext;
  agentName?: string;
  actor_worker_id?: string | null;
  template_id?: unknown;
  title?: unknown;
  assignee?: unknown;
  deadline?: unknown;
  sprint_id?: unknown;
  column?: unknown;
}

const RPC_PARSE_MESSAGES: Record<string, string> = {
  invalid_sprint: 'Sprint not found in this workspace.',
  invalid_assignee: 'Assignee is not an active worker of this workspace.',
  invalid_column: 'Invalid column. Must be one of: backlog, in_progress, review',
  invalid_title: 'title must be 1..500 characters.',
  too_many_subtasks: 'Too many subtasks (max 10, SUB-01).',
  invalid_subtask: 'Checklist contains an invalid item.',
};

export async function applyTaskTemplate(
  params: ApplyTaskTemplateParams,
): Promise<DomainResult<Record<string, unknown>>> {
  try {
    const supabase = getSupabaseClient() as any;
    const workspaceId = params.key.workspaceId;
    if (typeof params.template_id !== 'string' || !params.template_id.trim()) {
      throw invalidParams('template_id is required.');
    }
    const templateId = params.template_id.trim();
    const titleOverride = parseTitle(params.title, false);
    let assigneeSourceId: string | null = null;
    if (params.assignee !== undefined && params.assignee !== null) {
      if (typeof params.assignee !== 'string' || !params.assignee.trim()) {
        throw invalidParams('assignee must be a non-empty string (worker source_id).');
      }
      assigneeSourceId = params.assignee.trim();
    }
    let deadlineIso: string | null = null;
    if (params.deadline !== undefined && params.deadline !== null) {
      if (typeof params.deadline !== 'string' || !params.deadline.trim()) {
        throw invalidParams('deadline must be an ISO date string.');
      }
      const parsed = Date.parse(params.deadline.trim());
      if (!Number.isFinite(parsed)) throw invalidParams('deadline must be a valid ISO date string.');
      deadlineIso = new Date(parsed).toISOString();
    }
    let sprintId: string | null = null;
    if (params.sprint_id !== undefined && params.sprint_id !== null) {
      if (typeof params.sprint_id !== 'string' || !params.sprint_id.trim()) {
        throw invalidParams('sprint_id must be a non-empty string.');
      }
      sprintId = params.sprint_id.trim();
    }
    let column = 'backlog';
    if (params.column !== undefined && params.column !== null) {
      if (
        typeof params.column !== 'string' ||
        !(VALID_COLUMNS as readonly string[]).includes(params.column)
      ) {
        throw invalidParams('column must be backlog, in_progress or review.');
      }
      column = params.column;
    }

    const isAssistant =
      typeof params.actor_worker_id === 'string' && params.actor_worker_id.trim().length > 0;
    let actorWorkerId: string | null = null;
    if (isAssistant) {
      const workerId = params.actor_worker_id!.trim();
      const { data: worker, error: workerError } = await supabase
        .from('workers')
        .select('id')
        .eq('id', workerId)
        .eq('workspace_id', workspaceId)
        .eq('type', 'human')
        .eq('is_active', true)
        .maybeSingle();
      if (workerError) throw internalError('Failed to resolve the actor.');
      if (!worker) throw forbidden('Only an active human participant can apply a task template.');
      actorWorkerId = workerId;
    } else {
      if (!params.key.allowedTools) throw forbidden('Tool is not permitted.');
      actorWorkerId = await requireAgentWorkerId(params.agentName ?? params.key.keyAgentName, workspaceId);
    }

    const { data: template, error: templateError } = await supabase
      .from('task_templates')
      .select(TEMPLATE_SELECT)
      .eq('id', templateId)
      .eq('workspace_id', workspaceId)
      .eq('is_archived', false)
      .maybeSingle();
    if (templateError) {
      console.error('applyTaskTemplate: template query error', templateError);
      throw internalError('Failed to load task template.');
    }
    if (!template) throw invalidParams('Template not found.');

    let assignedTo: string | null = null;
    if (assigneeSourceId) {
      const { data: worker, error: workerError } = await supabase
        .from('workers')
        .select('id')
        .eq('workspace_id', workspaceId)
        .eq('source_id', assigneeSourceId)
        .eq('is_active', true)
        .maybeSingle();
      if (workerError) throw internalError('Failed to resolve the assignee.');
      if (!worker) throw invalidParams('Assignee not found.');
      assignedTo = String(worker.id);
    }

    if (!isAssistant) {
      await checkAndDecrementQuota(workspaceId, params.agentName ?? params.key.keyAgentName);
    }

    const checklist = Array.isArray(template.checklist) ? template.checklist : [];
    const { data: result, error: rpcError } = await supabase.rpc('create_task_from_template', {
      p_workspace_id: workspaceId,
      p_title: titleOverride ?? template.title,
      p_description: template.description_template ?? null,
      p_priority: template.priority ?? 'medium',
      p_tags: Array.isArray(template.tags) ? template.tags : [],
      p_complexity: template.complexity ?? null,
      p_cognitive_weight: template.cognitive_weight ?? 1,
      p_column: column,
      p_created_by: actorWorkerId,
      p_assigned_to: assignedTo,
      p_deadline: deadlineIso,
      p_sprint_id: sprintId,
      p_source: isAssistant ? 'bot' : 'mcp',
      p_subtasks: checklist,
    });
    if (rpcError) {
      const message = String((rpcError as { message?: unknown }).message ?? '');
      for (const [code, text] of Object.entries(RPC_PARSE_MESSAGES)) {
        if (message.includes(code)) throw invalidParams(text);
      }
      if (message.includes('invalid_created_by')) throw forbidden('Actor is not a worker of this workspace.');
      console.error('applyTaskTemplate: rpc error', rpcError);
      throw internalError('Failed to create task from template.');
    }
    const payload = (result ?? {}) as Record<string, unknown>;
    const task = (payload.task ?? {}) as Record<string, unknown>;
    const subtasks = Array.isArray(payload.subtasks) ? payload.subtasks : [];
    if (typeof task.id === 'string') {
      await logAgentEvent(
        workspaceId,
        params.agentName ?? params.key.keyAgentName,
        'apply_task_template',
        task.id,
        'Created task from template: ' + String(template.name ?? ''),
        { template_id: templateId, subtasks: subtasks.length, column },
        null,
      );
    }
    return { success: true, template_id: templateId, task, subtasks };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    console.error('applyTaskTemplate: unexpected error', error);
    throw internalError('Failed to create task from template.');
  }
}
