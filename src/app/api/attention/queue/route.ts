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
import { authenticateRequest, authenticateTelegramOnly } from '../../../../../lib/api-auth';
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
import {
  buildAttentionViewerScope,
  filterRelevantAttentionItems,
  type AttentionTaskInfo,
} from '../../../../lib/server/attentionRelevance';
import {
  callBundleRpc,
  isBundleRpcEnabled,
  RPC_BUNDLE_FN,
  type AttentionBundle,
} from '../../../../../lib/server/rpcBundle';
import { recordBoardUnavailable } from '../../../../../lib/server/rpcMetrics';

const EMPTY_PAGE = {
  items: [],
  counters: { all: 0, agents: 0, humans: 0, snoozed: 0, byKind: {} },
  total: 0,
  next_cursor: null,
};

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  try {
    const body = await req.json();
    const initData = body.init_data as string | undefined;
    const scope = body.scope as string | undefined;
    const requestedWorkspaceId = body.workspace_id as string | undefined;
    const filter = (body.filter as AttentionFilter | undefined) ?? 'all';
    const limit = typeof body.limit === 'number' ? body.limit : 20;
    const cursor = (body.cursor as string | null | undefined) ?? null;

    const supabase = createServerClient();
    const anySupabase = supabase as any;

    // ─── Новый путь (RPC-бандл, шаг 2 техплана нагрузки) ───────────────────
    if (isBundleRpcEnabled()) {
      const telegramAuth = await authenticateTelegramOnly(initData);
      if (!telegramAuth.authenticated) {
        return NextResponse.json(
          { error: telegramAuth.error || 'Не авторизован' },
          { status: telegramAuth.status || 401 },
        );
      }
      if (scope !== 'workspace' && scope !== 'all') {
        return NextResponse.json({ error: 'invalid_scope' }, { status: 400 });
      }
      if (filter !== 'all' && filter !== 'agents' && filter !== 'humans' && filter !== 'snoozed') {
        return NextResponse.json({ error: 'invalid_filter' }, { status: 400 });
      }
      if (scope === 'workspace' && !requestedWorkspaceId) {
        return NextResponse.json({ error: 'workspace_id_required' }, { status: 400 });
      }

      const outcome = await callBundleRpc<AttentionBundle>(
        RPC_BUNDLE_FN.attention,
        {
          p_telegram_id: telegramAuth.telegramId,
          // NULL = «все мои доски»; чужая доска отбрасывается внутри функции.
          p_workspace_ids: scope === 'workspace' ? [requestedWorkspaceId!] : null,
        },
        anySupabase,
      );

      if (outcome.status === 'degraded') {
        // Тяжёлый старый путь не выполняем. Пустую очередь с кодом 200 не
        // отдаём: пользователь увидел бы «очередь пуста», а не «не удалось
        // загрузить». 503 + код — клиент покажет ошибку загрузки.
        console.error(`[attention/queue] bundle degraded code=${outcome.code}`);
        recordBoardUnavailable('attention-queue');
        return NextResponse.json(
          { success: false, error: 'attention_unavailable', degraded: true },
          { status: 503 },
        );
      }

      if (outcome.status === 'ok') {
        const bundle = outcome.data;
        const bundleWorkspaceIds = bundle.workspace_ids ?? [];
        // Проверка членства — ПОСЛЕ ответа функции (план §2.1).
        if (scope === 'workspace' && !bundleWorkspaceIds.includes(requestedWorkspaceId!)) {
          return NextResponse.json({ error: 'not_a_member' }, { status: 403 });
        }
        if (bundleWorkspaceIds.length === 0) {
          return NextResponse.json({ success: true, data: EMPTY_PAGE });
        }
        return buildAttentionBundleResponse(
          bundle,
          { scope, filter, limit, cursor },
          anySupabase,
          startedAt,
        );
      }
      // status === 'fallback' → один откат на старый путь (ниже).
    }

    // ─── Старый путь (без изменений; при BUNDLE_RPC_ENABLED=false) ──────────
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

    const [reviewResult, escalationResult, orphanResult, overloadResult, failedResult, workersResult, stateResult, waitingAgentResult, stoppedResult] =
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
          .select('id, workspace_id, type, display_name, source_id, role')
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
        anySupabase
          .from('stopped_tasks')
          .select('task_id, workspace_id, title, task_number, moved_to_column_at, stopped_at, stopped_by_name, stop_reason, execution_id, agent_name, resume_agent_name, resume_available')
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
      stopped: stoppedResult,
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
    // Список id расширен задачами ревью и ожидания агента: по ним же смотрим,
    // кому пункт релевантен (постановщик/исполнитель/ревьюер).
    const taskIds = Array.from(
      new Set([
        ...failedRuns.map((row) => row.task_id).filter((id): id is string => Boolean(id)),
        ...(escalationResult.data || []).map((row: { id: string }) => row.id),
        ...(orphanResult.data || []).map((row: { id: string }) => row.id),
        ...(reviewResult.data || []).map((row: { id: string }) => row.id),
        ...(waitingAgentResult.data || []).map((row: { task_id: string }) => row.task_id),
        ...(stoppedResult.data || []).map((row: { task_id: string }) => row.task_id),
      ]),
    );
    const taskTitles: Record<string, string> = {};
    const taskNumbers: Record<string, number | null> = {};
    // Данные задач для фильтра релевантности (кому пункт вообще наш).
    const taskInfoById: Record<string, AttentionTaskInfo> = {};
    if (taskIds.length > 0) {
      const { data: titleRows, error: titleError } = await supabase
        .from('tasks')
        .select('id, title, task_number, workspace_id, created_by, assigned_to, reviewer_id')
        .in('id', taskIds);
      if (titleError) {
        console.error('attention/queue: task titles query error', titleError);
        return NextResponse.json({ error: 'database_error' }, { status: 500 });
      }
      for (const row of (titleRows || []) as Array<{
        id: string;
        title: string;
        task_number: number | null;
        workspace_id: string;
        created_by: string | null;
        assigned_to: string | null;
        reviewer_id: string | null;
      }>) {
        taskTitles[row.id] = row.title;
        taskNumbers[row.id] = row.task_number ?? null;
        taskInfoById[row.id] = {
          workspace_id: row.workspace_id,
          created_by: row.created_by ?? null,
          assigned_to: row.assigned_to ?? null,
          reviewer_id: row.reviewer_id ?? null,
        };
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
      stoppedRows: (stoppedResult.data || []) as never,
      taskTitles,
      taskNumbers,
      taskPrefixByWorkspace,
    };

    // Показываем только то, что относится ко мне: постановщику задачи, её
    // исполнителю/ревьюеру либо владельцу/администратору доски. Иначе в
    // очереди видны чужие сигналы (доска BLTV: падение агента по задаче
    // коллеги, ревью чужой сдачи, перегрузка другого участника).
    const viewerScope = buildAttentionViewerScope(
      ((workersResult.data || []) as Array<{
        id: string;
        workspace_id: string;
        type: string | null;
        role: string | null;
        source_id: string | null;
      }>).filter((row) => row.source_id === profileId && row.type === 'human'),
    );

    const items = filterRelevantAttentionItems(
      buildAttentionQueue(buildInput),
      viewerScope,
      taskInfoById,
    );
    const snoozedItems = filterRelevantAttentionItems(
      buildSnoozedAttentionQueue(buildInput),
      viewerScope,
      taskInfoById,
    );
    // Счётчики вкладок считаются по всей очереди и не зависят от активной вкладки.
    const counters = countAttentionItems([...items, ...snoozedItems]);

    // Диагностика очереди: пустой счётчик при непустой выборке — это уже
    // другой симптом, чем «очередь пуста на самом деле».
    console.log(
      `[attention/queue] scope=${scope} profile=${profileId} workspaces=${workspaceIds.length} items=${items.length} snoozed=${snoozedItems.length} took=${Date.now() - startedAt}ms`
    );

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

/**
 * Сборка очереди «Требует внимания» из ответа get_attention_bundle.
 *
 * Данные приходят теми же строками, что и на старом пути, поэтому чистая
 * сборка (buildAttentionQueue) и правило релевантности остаются теми же.
 * Цикл cleanupStaleOverloadState остаётся в роуте: он пишет (DELETE), а
 * функция только читает.
 */
async function buildAttentionBundleResponse(
  bundle: AttentionBundle,
  options: {
    scope: string;
    filter: AttentionFilter;
    limit: number;
    cursor: string | null;
  },
  anySupabase: unknown,
  startedAt: number,
): Promise<NextResponse> {
  const sources = bundle.sources ?? {};
  const reviewRows = (sources.review ?? []) as never;
  const escalationRows = (sources.escalations ?? []) as never;
  const orphanRows = (sources.orphan ?? []) as never;
  const failedRunRows = (sources.failed ?? []) as never;
  const overloadRows = (sources.overload ?? []) as never;
  const workerRows = (sources.workers ?? []) as never;
  const stateRows = (sources.state ?? []) as never;
  const waitingAgentRows = (sources.waiting_agent ?? []) as never;
  const stoppedRows = (sources.stopped ?? []) as never;
  const taskRows = (sources.tasks ?? []) as Array<{
    id: string;
    title: string;
    task_number: number | null;
    workspace_id: string;
    created_by: string | null;
    assigned_to: string | null;
    reviewer_id: string | null;
  }>;

  // Отметка «обработано» у вида overload снимается, как только перегрузка спала.
  try {
    await cleanupStaleOverloadState(
      anySupabase as AttentionStateDeleter,
      stateRows as unknown as Array<{
        workspace_id: string;
        item_kind: string;
        item_ref: string;
        processed_at: string | null;
      }>,
      overloadRows as unknown as Array<{ id: string; workspace_id: string }>,
    );
  } catch (cleanupError) {
    console.error('attention/queue: stale overload cleanup error', cleanupError);
  }

  const taskTitles: Record<string, string> = {};
  const taskNumbers: Record<string, number | null> = {};
  const taskInfoById: Record<string, AttentionTaskInfo> = {};
  for (const row of taskRows) {
    taskTitles[row.id] = row.title;
    taskNumbers[row.id] = row.task_number ?? null;
    taskInfoById[row.id] = {
      workspace_id: row.workspace_id,
      created_by: row.created_by ?? null,
      assigned_to: row.assigned_to ?? null,
      reviewer_id: row.reviewer_id ?? null,
    };
  }

  const taskPrefixByWorkspace: Record<string, string> = {};
  for (const row of bundle.workspaces ?? []) {
    taskPrefixByWorkspace[row.id] = row.task_prefix ?? 'TASK';
  }

  const buildInput = {
    reviewRows,
    escalationRows,
    orphanRows,
    failedRunRows,
    overloadRows,
    workerRows,
    stateRows,
    waitingAgentRows,
    stoppedRows,
    taskTitles,
    taskNumbers,
    taskPrefixByWorkspace,
  };

  const viewerScope = buildAttentionViewerScope(
    (workerRows as unknown as Array<{
      id: string;
      workspace_id: string;
      type: string | null;
      role: string | null;
      source_id: string | null;
    }>).filter((row) => row.source_id === bundle.profile_id && row.type === 'human'),
  );

  const items = filterRelevantAttentionItems(
    buildAttentionQueue(buildInput),
    viewerScope,
    taskInfoById,
  );
  const snoozedItems = filterRelevantAttentionItems(
    buildSnoozedAttentionQueue(buildInput),
    viewerScope,
    taskInfoById,
  );
  const counters = countAttentionItems([...items, ...snoozedItems]);

  console.log(
    `[attention/queue] scope=${options.scope} profile=${bundle.profile_id} workspaces=${(bundle.workspace_ids ?? []).length} items=${items.length} snoozed=${snoozedItems.length} took=${Date.now() - startedAt}ms`
  );

  return NextResponse.json({
    success: true,
    data: paginateAttentionQueue(options.filter === 'snoozed' ? snoozedItems : items, {
      filter: options.filter,
      limit: options.limit,
      cursor: options.cursor,
      counters,
    }),
  });
}
