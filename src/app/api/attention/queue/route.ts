'use server';

/**
 * POST /api/attention/queue — очередь «Требует внимания» (ONIT-82).
 *
 * scope = 'workspace' (Flow Board, активная доска) | 'all' («Стол», все доски).
 * workspace_id из тела не доверяем: членство проверяется по workers, чужой id → 403.
 * Сборка и пагинация — в чистом src/lib/server/attentionQueue.ts.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { authenticateRequest } from '../../../../../lib/api-auth';
import {
  buildAttentionQueue,
  buildSnoozedAttentionQueue,
  countAttentionItems,
  paginateAttentionQueue,
  type AttentionFilter,
} from '../../../../lib/server/attentionQueue';
import {
  cleanupStaleOverloadState,
  type AttentionStateDeleter,
} from '../../../../lib/server/attentionActions';

const EMPTY_PAGE = {
  items: [],
  counters: { all: 0, agents: 0, humans: 0, snoozed: 0, byKind: {} },
  total: 0,
  next_cursor: null,
};

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const initData = body.init_data as string | undefined;
    const scope = body.scope as string | undefined;
    const requestedWorkspaceId = body.workspace_id as string | undefined;
    const filter = (body.filter as AttentionFilter | undefined) ?? 'all';
    const limit = typeof body.limit === 'number' ? body.limit : 20;
    const cursor = (body.cursor as string | null | undefined) ?? null;

    const auth = await authenticateRequest(initData);
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }
    if (scope !== 'workspace' && scope !== 'all') {
      return NextResponse.json({ error: 'invalid_scope' }, { status: 400 });
    }
    if (filter !== 'all' && filter !== 'agents' && filter !== 'humans' && filter !== 'snoozed') {
      return NextResponse.json({ error: 'invalid_filter' }, { status: 400 });
    }

    const supabase = createServerClient();
    const anySupabase = supabase as any;
    const profileId = auth.profileId!;

    const { data: userWorkers, error: userWorkersError } = await supabase
      .from('workers')
      .select('workspace_id')
      .eq('source_id', profileId)
      .eq('is_active', true);
    if (userWorkersError) {
      console.error('attention/queue: workers query error', userWorkersError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }

    const memberWorkspaceIds = (userWorkers || [])
      .map((w: { workspace_id: string | null }) => w.workspace_id)
      .filter((id: string | null | undefined): id is string => Boolean(id));

    let workspaceIds = memberWorkspaceIds;
    if (scope === 'workspace') {
      if (!requestedWorkspaceId) {
        return NextResponse.json({ error: 'workspace_id_required' }, { status: 400 });
      }
      if (!memberWorkspaceIds.includes(requestedWorkspaceId)) {
        return NextResponse.json({ error: 'not_a_member' }, { status: 403 });
      }
      workspaceIds = [requestedWorkspaceId];
    }

    if (workspaceIds.length === 0) {
      return NextResponse.json({ success: true, data: EMPTY_PAGE });
    }

    const [reviewResult, escalationResult, orphanResult, overloadResult, failedResult, workersResult, stateResult, waitingAgentResult] =
      await Promise.all([
        supabase
          .from('tasks')
          .select('id, title, workspace_id, reviewer_id, assigned_to, task_number, moved_to_column_at')
          .in('workspace_id', workspaceIds)
          .eq('column', 'review')
          .is('parent_task_id', null),
        anySupabase
          .from('pending_escalations')
          .select('id, title, workspace_id, escalation_reason, assigned_agent, moved_to_column_at')
          .in('workspace_id', workspaceIds),
        anySupabase
          .from('orphan_blockers')
          .select('id, title, workspace_id, assigned_to, assignee_name, moved_to_column_at')
          .in('workspace_id', workspaceIds),
        anySupabase
          .from('overloaded_workers')
          .select('id, display_name, workspace_id, total_load, threshold')
          .in('workspace_id', workspaceIds),
        anySupabase
          .from('agent_runs')
          .select('id, task_id, workspace_id, error_code, error_text, finished_at')
          .in('workspace_id', workspaceIds)
          .eq('status', 'failed'),
        supabase
          .from('workers')
          .select('id, workspace_id, type, display_name')
          .in('workspace_id', workspaceIds)
          .eq('is_active', true),
        anySupabase
          .from('attention_item_state')
          .select('workspace_id, item_kind, item_ref, processed_at, snoozed_until')
          .in('workspace_id', workspaceIds),
        anySupabase
          .from('waiting_agent_tasks')
          .select('task_id, workspace_id, title, agent_name, waiting_since, connector_paused')
          .in('workspace_id', workspaceIds),
      ]);

    for (const [name, result] of Object.entries({
      review: reviewResult,
      escalations: escalationResult,
      orphanBlockers: orphanResult,
      overload: overloadResult,
      failedRuns: failedResult,
      workers: workersResult,
      state: stateResult,
      waitingAgent: waitingAgentResult,
    })) {
      if (result.error) {
        console.error(`attention/queue: ${name} query error`, result.error);
        return NextResponse.json({ error: 'database_error' }, { status: 500 });
      }
    }

    // Отметка «обработано» у вида overload снимается, как только перегрузка спала:
    // иначе при новой перегрузке пункт не показался бы никогда. Ошибка очистки
    // выдачу не ломает — пункт просто останется скрытым до следующего чтения.
    try {
      await cleanupStaleOverloadState(
        anySupabase as unknown as AttentionStateDeleter,
        (stateResult.data || []) as Array<{
          workspace_id: string;
          item_kind: string;
          item_ref: string;
          processed_at: string | null;
        }>,
        (overloadResult.data || []) as Array<{ id: string; workspace_id: string }>,
      );
    } catch (cleanupError) {
      console.error('attention/queue: stale overload cleanup error', cleanupError);
    }

    const failedRuns = (failedResult.data || []) as Array<{ task_id: string | null }>;
    // Номера задач нужны для «ALP-41» в строке очереди. Вьюхи pending_escalations
    // и orphan_blockers колонки task_number не содержат — номера берём из tasks.
    const taskIds = Array.from(
      new Set([
        ...failedRuns.map((row) => row.task_id).filter((id): id is string => Boolean(id)),
        ...(escalationResult.data || []).map((row: { id: string }) => row.id),
        ...(orphanResult.data || []).map((row: { id: string }) => row.id),
      ]),
    );
    const taskTitles: Record<string, string> = {};
    const taskNumbers: Record<string, number | null> = {};
    if (taskIds.length > 0) {
      const { data: titleRows, error: titleError } = await supabase
        .from('tasks')
        .select('id, title, task_number')
        .in('id', taskIds);
      if (titleError) {
        console.error('attention/queue: task titles query error', titleError);
        return NextResponse.json({ error: 'database_error' }, { status: 500 });
      }
      for (const row of (titleRows || []) as Array<{
        id: string;
        title: string;
        task_number: number | null;
      }>) {
        taskTitles[row.id] = row.title;
        taskNumbers[row.id] = row.task_number ?? null;
      }
    }

    // Префикс доски («ALP») — из него собирается номер задачи «ALP-41».
    const { data: workspaceRows, error: workspaceError } = await supabase
      .from('workspaces')
      .select('id, task_prefix')
      .in('id', workspaceIds);
    if (workspaceError) {
      console.error('attention/queue: workspaces query error', workspaceError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }
    const taskPrefixByWorkspace: Record<string, string> = {};
    for (const row of (workspaceRows || []) as Array<{
      id: string;
      task_prefix: string | null;
    }>) {
      taskPrefixByWorkspace[row.id] = row.task_prefix ?? 'TASK';
    }

    const buildInput = {
      reviewRows: (reviewResult.data || []) as never,
      escalationRows: (escalationResult.data || []) as never,
      orphanRows: (orphanResult.data || []) as never,
      failedRunRows: (failedResult.data || []) as never,
      overloadRows: (overloadResult.data || []) as never,
      workerRows: (workersResult.data || []) as never,
      stateRows: (stateResult.data || []) as never,
      waitingAgentRows: (waitingAgentResult.data || []) as never,
      taskTitles,
      taskNumbers,
      taskPrefixByWorkspace,
    };

    const items = buildAttentionQueue(buildInput);
    const snoozedItems = buildSnoozedAttentionQueue(buildInput);
    // Счётчики вкладок считаются по всей очереди и не зависят от активной вкладки.
    const counters = countAttentionItems([...items, ...snoozedItems]);

    return NextResponse.json({
      success: true,
      data: paginateAttentionQueue(filter === 'snoozed' ? snoozedItems : items, {
        filter,
        limit,
        cursor,
        counters,
      }),
    });
  } catch (err) {
    console.error('attention/queue: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
