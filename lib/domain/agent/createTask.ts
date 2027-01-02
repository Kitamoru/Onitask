// lib/domain/agent/createTask.ts
// MCP Contract v0.8.0 §4.3.
// Flow: rate limit (PG count) → blocker exists → DFS cycle BEFORE INSERT →
//       atomic quota → insert task (+ optional blocks edge) → agent_events.

import {
  getSupabaseClient,
  checkTaskCreationRateLimit,
  checkAndDecrementQuota,
  inferComplexity,
  logAgentEvent,
} from '../../shared/mcpAuth';
import { requireAgentWorkerId } from '../../shared/agentTaskAccess';
import { mapCreateRelationError } from '../../shared/taskRelations';
import {
  VALID_AGENT_ENRICHMENT,
  resolveAgentTaskEnrichment,
  type AgentEnrichmentStrategy,
} from './enrichmentPolicy';
import {
  invalidParams,
  blockerNotFound,
  workerNotFound,
  relationTaskDone,
  internalError,
} from '../../shared/errors';
import type {
  CreateTaskParams,
  CreateTaskResult,
  DomainResult,
  DryRunResult,
} from '../../shared/types';

const VALID_COLUMNS = ['backlog', 'in_progress', 'review'] as const;
const VALID_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;

export interface CreateTaskOptions {
  /** Пакет create_tasks: запросный лимит уже проверен на уровне пакета. */
  skipRateLimit?: boolean;
  /** Пакет create_tasks: квота проверяется/списывается один раз на пакет. */
  skipQuota?: boolean;
  /** Пакет create_tasks: аудит пишется одним событием пакета. */
  skipAudit?: boolean;
  /** Пакетный dry_run: blocked_by — temp_key другого элемента, без проверки в БД. */
  tempBlockerKey?: string | null;
  /** Размер пакета create_tasks (по умолчанию 1): >1 переводит unassigned в skip. */
  batchSize?: number;
}

export async function createTask(
  params: CreateTaskParams & { dry_run: true },
  options?: CreateTaskOptions
): Promise<DomainResult<DryRunResult>>;
export async function createTask(
  params: CreateTaskParams,
  options?: CreateTaskOptions
): Promise<DomainResult<CreateTaskResult>>;
export async function createTask(
  params: CreateTaskParams,
  options: CreateTaskOptions = {}
): Promise<DomainResult<CreateTaskResult | DryRunResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  // --- Validation -----------------------------------------------------------
  if (!params.title || typeof params.title !== 'string') {
    throw invalidParams('title is required.');
  }
  if (params.column && !VALID_COLUMNS.includes(params.column)) {
    throw invalidParams(
      `Invalid column value. Must be one of: ${VALID_COLUMNS.join(', ')}`
    );
  }
  if (
    params.priority &&
    !VALID_PRIORITIES.includes(params.priority)
  ) {
    throw invalidParams(
      `Invalid priority value. Must be one of: ${VALID_PRIORITIES.join(', ')}`
    );
  }
  if (params.complexity && ![1, 2, 3].includes(params.complexity)) {
    throw invalidParams('Invalid complexity value. Must be 1, 2, or 3.');
  }
  if (params.deadline && isNaN(Date.parse(params.deadline))) {
    throw invalidParams('Invalid deadline format. Use ISO 8601.');
  }
  if (
    params.enrichment !== undefined &&
    !(VALID_AGENT_ENRICHMENT as readonly unknown[]).includes(params.enrichment)
  ) {
    throw invalidParams(
      `Invalid enrichment value. Must be one of: ${VALID_AGENT_ENRICHMENT.join(', ')}`
    );
  }

  // --- Rate limit (Postgres count over agent_events, 60s rolling window) ----
  if (!options.skipRateLimit) {
    await checkTaskCreationRateLimit(
      workspaceId,
      agentName,
      key.maxTasksPerMinute
    );
  }

  // --- Blocker checks BEFORE any INSERT --------------------------------------
  // RPC create_task_block_relation откажет завершённому блокеру уже ПОСЛЕ
  // вставки задачи, поэтому проверяем заранее: отказ до записи не оставляет
  // сироты.
  let relationCreated = false;
  const effectiveBlockedBy = options.tempBlockerKey ?? params.blocked_by ?? null;
  if (params.blocked_by && !options.tempBlockerKey) {
    const { data: blockerTask } = await supabase
      .from('tasks')
      .select('id, "column"')
      .eq('workspace_id', workspaceId)
      .eq('id', params.blocked_by)
      .maybeSingle();

    if (!blockerTask) throw blockerNotFound();
    if (blockerTask.column === 'done') {
      throw relationTaskDone('the blocker task is already done');
    }

    // A brand-new task has no outgoing edges, so a dependency cycle is
    // structurally impossible before INSERT. The DB BEFORE trigger performs
    // the authoritative check for every writer after the row is materialized.
  }

  // --- Atomic quota (A-3) ----------------------------------------------------
  if (!params.dry_run && !options.skipQuota) {
    await checkAndDecrementQuota(workspaceId, agentName);
  }

  // --- Resolve assignee -------------------------------------------------------
  let assignedTo: string | null = null;
  let assignedWorkerType: string | null = null;
  if (params.assignee) {
    const { data: worker } = await supabase
      .from('workers')
      .select('id, type')
      .eq('source_id', params.assignee)
      .eq('workspace_id', workspaceId)
      .eq('is_active', true)
      .maybeSingle();
    if (!worker) throw workerNotFound(params.assignee);
    assignedTo = worker.id as string;
    assignedWorkerType = (worker.type as string | null) ?? null;
  }

  // --- Author attribution (tasks.created_by → workers.id) --------------------
  // Own worker (INV-04). Fixes bot_notify recipient resolution (assignment /
  // done / started notifications target tasks.created_by) and the
  // '✍️ Постановщик' line of the unified task card for agent-created tasks.
  // requireAgentWorkerId, а не resolveAgentWorkerId: задача без авторства и
  // связь без авторства ломают delete_task/remove_relation (NULL считается
  // чужим), поэтому лучше отказать, чем создать unattributed-строку.
  const authorWorkerId = await requireAgentWorkerId(agentName, workspaceId);

  // --- Workspace task_prefix (INV-11) ----------------------------------------
  const { data: ws } = await supabase
    .from('workspaces')
    .select('task_prefix')
    .eq('id', workspaceId)
    .maybeSingle();

  // --- Insert task -------------------------------------------------------------
  const resolvedColumn = params.column ?? 'backlog';
  const isInbox = !params.column; // no explicit column → inbox
  const enrichmentStrategy: AgentEnrichmentStrategy = resolveAgentTaskEnrichment({
    explicit: params.enrichment ?? null,
    isInbox,
    assignedWorkerType,
    batchSize: options.batchSize ?? 1,
  });
  const resolvedComplexity =
    params.complexity ?? inferComplexity(params.description);
  const resolvedPriority = params.priority ?? 'medium';
  const resolvedDeadline = params.deadline
    ? new Date(params.deadline).toISOString()
    : null;

  if (params.dry_run) {
    return {
      success: true,
      dry_run: true,
      preview: {
        action: 'create_task',
        task: {
          title: params.title,
          description: params.description ?? null,
          column: resolvedColumn,
          priority: resolvedPriority,
          assigned_to: assignedTo,
          tags: params.tags ?? [],
          deadline: resolvedDeadline,
          complexity: resolvedComplexity,
          is_inbox: isInbox,
          is_blocked: !!effectiveBlockedBy,
          source: 'mcp',
          enrichment_strategy: enrichmentStrategy,
          version: 1,
        },
        blocked_by: effectiveBlockedBy,
      },
    };
  }

  const { data: counterData, error: counterError } = await supabase.rpc(
    'next_task_number',
    { p_workspace_id: workspaceId }
  );
  if (counterError || typeof counterData !== 'number') {
    throw internalError('Failed to generate task number.');
  }

  const { data: newTask, error: insertError } = await supabase
    .from('tasks')
    .insert({
      workspace_id: workspaceId,
      task_number: counterData,
      title: params.title,
      description: params.description ?? null,
      raw_input: `${params.title}
${params.description ?? ''}`,
      column: resolvedColumn,
      priority: resolvedPriority,
      assigned_to: assignedTo,
      created_by: authorWorkerId ?? null,
      tags: params.tags ?? [],
      deadline: resolvedDeadline,
      complexity: resolvedComplexity,
      is_inbox: isInbox,
      is_blocked: !!effectiveBlockedBy,
      source: 'mcp',
      enrichment_strategy: enrichmentStrategy,
      cognitive_weight: 1, // updated later by F-03
      clarity_score: null,
      version: 1,
    })
    .select('id, task_number, title, column, created_at, version')
    .single();

  if (insertError || !newTask) {
    console.error('Task insert error:', insertError);
    throw internalError('Failed to create task.');
  }

  // --- Deterministic skip row (политика agent-created, миграция 228) --------
  // skip-исходы (batch/inbox/агент-исполнитель/явный skip) не ставят job в
  // enrichment_queue; строка task_enrichments нужна доске, чтобы карточка не
  // оставалась pending и знала причину (hint_null_reason='skip').
  if (enrichmentStrategy === 'skip') {
    const { error: skipRowError } = await supabase.from('task_enrichments').insert({
      task_id: newTask.id as string,
      workspace_id: workspaceId,
      cognitive_weight: null,
      story_points: null,
      enrichment_status: 'done',
      model_used: 'deterministic',
      hint_null_reason: 'skip',
    });
    if (skipRowError) {
      console.error('create_task deterministic enrichment insert failed:', skipRowError);
      const { error: rollbackError } = await supabase
        .from('tasks')
        .delete()
        .eq('id', newTask.id as string);
      if (rollbackError) {
        console.error('create_task deterministic rollback failed:', rollbackError);
      }
      throw internalError('Failed to record enrichment skip state.');
    }
  }

  // --- Optional blocks edge -----------------------------------------------------
  // Через RPC create_task_block_relation (миграция 097), а не прямым INSERT:
  // RPC синхронизирует is_blocked, проверяет цикл и пишет created_by. Прямой
  // INSERT оставлял связь без авторства — и агент не мог ни снять, ни удалить
  // собственную связь (NULL считается чужим).
  if (params.blocked_by) {
    const { error: relError } = await (
      supabase as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{
          data: unknown;
          error: { code?: string; message: string } | null;
        }>;
      }
    ).rpc('create_task_block_relation', {
      p_workspace_id: workspaceId,
      p_from_task_id: params.blocked_by,
      p_to_task_id: newTask.id,
      p_created_by: authorWorkerId,
    });

    if (relError) {
      // Компенсация: задача создана секунду назад (version = 1), никто её не
      // трогал. Откатываем, чтобы агент не получил «задачу без связи» и не
      // разбирался, почему блокировка не встала.
      const { error: rollbackError } = await supabase
        .from('tasks')
        .delete()
        .eq('id', newTask.id as string);
      if (rollbackError) {
        console.error('create_task relation rollback failed:', rollbackError);
      }
      throw mapCreateRelationError(relError.message);
    }
    relationCreated = true;
  }

  // --- Memento / audit trail -----------------------------------------------------
  if (!options.skipAudit) {
    await logAgentEvent(
      workspaceId,
      agentName,
      'create_task',
      newTask.id as string,
      `Created task: ${params.title}`,
      {
        column: resolvedColumn,
        priority: resolvedPriority,
        complexity: resolvedComplexity,
        blocked_by: params.blocked_by ?? null,
        relation_created: relationCreated,
        enrichment_strategy: enrichmentStrategy,
      },
      null
    );
  }

  return {
    success: true,
    task: {
      task_id: newTask.id as string,
      task_number: newTask.task_number as number,
      full_id: `${(ws?.task_prefix as string) ?? 'TASK'}-${newTask.task_number}`,
      title: newTask.title as string,
      column: newTask.column as string,
      created_at: newTask.created_at as string,
      version: newTask.version as number,
      relation_created: relationCreated,
    },
  };
}