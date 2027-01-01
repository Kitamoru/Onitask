'use server';

/**
 * POST /api/workspaces/my-data Р Р†Р вЂљРІР‚Сњ Returns authenticated user's workspace data + flow metrics.
 *
 * Consolidated endpoint: returns workers, workspaces, tasks AND pre-computed metrics
 * in a single HTTP call.
 *
 * Optimization: when `partial: true` + `workspace_id` is provided, only tasks for the
 * requested workspace are fetched (not all tasks across all workspaces).
 *
 * Full load additionally returns `sprintsByWorkspace` Р Р†Р вЂљРІР‚Сњ active/planning sprint summary
 * per workspace for BoardCard on /boards.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { authenticateRequest, authenticateTelegramOnly } from '../../../../../lib/api-auth';
import {
  enrichTaskRowsBatch,
  enrichTaskRowsBatchFromBundle,
  type BundleTaskRow,
  type EnrichedTask,
} from '../../../../../lib/taskEnrichment';
import { buildSprintsByWorkspace } from '../../../../lib/sprintSummary';
import { computeSprintDays } from '../../../../lib/sprintDays';
import { pickPrimarySprint } from '@/lib/sprintSelection';
import {
  buildFlowMetrics,
  type FlowMetricsTask,
  type FlowMetricsWorker,
  type OrphanBlockerRow,
  type PendingEscalationRow,
  type ReviewBacklogRow,
  type StuckTaskRow,
  getSprintTaskStats,
} from '../../../../lib/server/flowMetrics';
import type { Database } from '../../../../../types/supabase';
import {
  callBundleRpc,
  isBundleRpcEnabled,
  RPC_BUNDLE_FN,
  type WorkspaceCoreBundle,
  type WorkspaceMetricsBundle,
} from '../../../../../lib/server/rpcBundle';
import { recordBoardUnavailable } from '../../../../../lib/server/rpcMetrics';
import { BOARD_UNAVAILABLE_CODE } from '@/lib/boardDataError';

type TasksRow = Database['public']['Tables']['tasks']['Row'];

/**
 * Колонки задач для загрузки доски.
 *
 * Раньше здесь стоял select('*') — вместе с embedding'ами (doc-rag): это
 * десятки килобайт текста на задачу, которые сервер тянул из Postgres и
 * выбрасывал (в ответ embedding'и не попадают). На доске с большим числом
 * задач такая выдача не укладывалась в клиентский таймаут — доска
 * оставалась пустой, и проблема была только на одной доске.
 */
const TASK_COLUMNS_FOR_BOARD = [
  'id',
  'workspace_id',
  'task_number',
  'title',
  'description',
  'tags',
  'column',
  'priority',
  'deadline',
  'deadline_urgency',
  'is_inbox',
  'is_blocked',
  'needs_human',
  'escalation_reason',
  'assigned_to',
  'reviewer_id',
  'handoff_to',
  'handoff_notes',
  'sprint_id',
  'cognitive_weight',
  'raw_input',
  'clarity_score',
  'complexity',
  'enrichment_strategy',
  'version',
  'moved_to_column_at',
  'position',
  'source',
  'metadata',
  'created_at',
  'updated_at',
  'created_by',
  'parent_task_id',
  'subtask_index',
].join(',');
type WorkersRow = Database['public']['Tables']['workers']['Row'];
type SprintsRow = Database['public']['Tables']['sprints']['Row'];

/** Р В РЎв„ўР РЋР вЂљР В Р’В°Р РЋРІР‚С™Р В РЎвЂќР В Р’В°Р РЋР РЏ Р РЋР С“Р В Р вЂ Р В РЎвЂўР В РўвЂР В РЎвЂќР В Р’В° Р РЋР С“Р В РЎвЂ”Р РЋР вЂљР В РЎвЂР В Р вЂ¦Р РЋРІР‚С™Р В Р’В° Р В РўвЂР В Р’В»Р РЋР РЏ BoardCard Р В Р вЂ¦Р В Р’В° /boards Р Р†Р вЂљРІР‚Сњ Р В РЎвЂР В Р’В· lib/sprintSummary */

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  try {
    const body = await req.json();
    const initData = body.init_data as string | undefined;
    const requestedWorkspaceId = body.workspace_id as string | undefined;
    const isPartial = body.partial as boolean | undefined;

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

      const telegramId = telegramAuth.telegramId!;
      // Частичная загрузка — только запрошенная доска, полная — все мои доски.
      const scopeIds = isPartial && requestedWorkspaceId ? [requestedWorkspaceId] : null;

      const [coreOutcome, metricsOutcome] = await Promise.all([
        callBundleRpc<WorkspaceCoreBundle>(
          RPC_BUNDLE_FN.core,
          {
            p_telegram_id: telegramId,
            p_workspace_ids: scopeIds,
            p_metrics_workspace_id: requestedWorkspaceId ?? null,
          },
          anySupabase,
        ),
        callBundleRpc<WorkspaceMetricsBundle>(
          RPC_BUNDLE_FN.metrics,
          {
            p_telegram_id: telegramId,
            p_workspace_id: requestedWorkspaceId ?? null,
          },
          anySupabase,
        ),
      ]);

      if (coreOutcome.status === 'degraded') {
        // Тяжёлый старый путь не выполняем. Но пустую доску с кодом 200 НЕ
        // отдаём: клиент затирал бы ею стор («задач нет») — это потеря данных
        // для пользователя. 503 + код: клиент оставит прежние задачи и
        // покажет баннер «данные недоступны».
        console.error(`[my-data] bundle degraded code=${coreOutcome.code}`);
        recordBoardUnavailable('my-data');
        return NextResponse.json(
          { success: false, error: BOARD_UNAVAILABLE_CODE, degraded: true },
          { status: 503 },
        );
      }

      if (coreOutcome.status === 'ok') {
        const core = coreOutcome.data;
        const workspaceIds = core.workspace_ids ?? [];
        // Проверка «доска не моя / не найдена» — ПОСЛЕ ответа функции.
        if (requestedWorkspaceId && !workspaceIds.includes(requestedWorkspaceId)) {
          return NextResponse.json({ error: 'workspace_not_found' }, { status: 404 });
        }
        // Метрики — отдельная функция: её отказ не роняет доску (частичная
        // устойчивость, приёмка шага 2 п.3).
        const metrics = metricsOutcome.status === 'ok' ? metricsOutcome.data : null;
        // Частичная деградация: доска пришла, метрики — нет. Без метки в теле
        // потеря метрик не видна ни клиенту, ни счётчикам (счётчик ведёт rpcBundle).
        const metricsDegraded = metricsOutcome.status !== 'ok';
        return buildBundleBoardResponse(core, metrics, {
          requestedWorkspaceId,
          isPartial,
          startedAt,
          metricsDegraded,
        });
      }
      // status === 'fallback' → один откат на старый путь (ниже).
    }

    // ─── Старый путь (без изменений; при BUNDLE_RPC_ENABLED=false) ──────────
    const auth = await authenticateRequest(initData);
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Р В РЎСљР В Р’Вµ Р В Р’В°Р В Р вЂ Р РЋРІР‚С™Р В РЎвЂўР РЋР вЂљР В РЎвЂР В Р’В·Р В РЎвЂўР В Р вЂ Р В Р’В°Р В Р вЂ¦' },
        { status: auth.status || 401 },
      );
    }

    const profileId = auth.profileId!;

    const { data: userWorkersData, error: userWorkersError } = await supabase
      .from('workers')
      .select('*')
      .eq('source_id', profileId)
      .eq('is_active', true);

    if (userWorkersError) {
      console.error('my-data: user workers query error', userWorkersError);
      return NextResponse.json({ error: 'database_error' }, { status: 500 });
    }

    const userWorkers = userWorkersData || [];
    const workspaceIds = userWorkers.map((w: any) => w.workspace_id).filter(Boolean);
    if (requestedWorkspaceId && !workspaceIds.includes(requestedWorkspaceId)) {
      return NextResponse.json({ error: 'workspace_not_found' }, { status: 404 });
    }
    const metricsWorkspaceId = requestedWorkspaceId || workspaceIds[0] || null;

    const taskWorkspaceIds =
      isPartial && requestedWorkspaceId ? [requestedWorkspaceId] : workspaceIds;

    // Full load: Р РЋР С“Р В РЎвЂ”Р РЋР вЂљР В РЎвЂР В Р вЂ¦Р РЋРІР‚С™Р РЋРІР‚в„– Р В РЎвЂ”Р В РЎвЂў Р В Р вЂ Р РЋР С“Р В Р’ВµР В РЎВ workspace. Partial: Р РЋРІР‚С™Р В РЎвЂўР В Р’В»Р РЋР Р‰Р В РЎвЂќР В РЎвЂў Р В Р’В°Р В РЎвЂќР РЋРІР‚С™Р В РЎвЂР В Р вЂ Р В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“.
    const sprintQueryWorkspaceIds =
      isPartial && requestedWorkspaceId ? [requestedWorkspaceId] : workspaceIds;

    const [
      allWorkspaceWorkersResult,
      wsResult,
      taskResult,
      enrichmentResult,
      settingsResult,
      reviewResult,
      stuckResult,
      orphanResult,
      escalationResult,
      sprintResult,
      waitingAgentResult,
    ] = await Promise.all([
      workspaceIds.length > 0
        ? supabase
            .from('workers')
            .select('*')
            .in('workspace_id', workspaceIds)
            .eq('is_active', true)
        : Promise.resolve({ data: [], error: null as any }),

      workspaceIds.length > 0
        ? supabase.from('workspaces').select('*').in('id', workspaceIds)
        : Promise.resolve({ data: [], error: null as any }),

      taskWorkspaceIds.length > 0
        ? supabase
            .from('tasks')
            .select(TASK_COLUMNS_FOR_BOARD)
            .in('workspace_id', taskWorkspaceIds)
        : Promise.resolve({ data: [], error: null as any }),

      taskWorkspaceIds.length > 0
        ? anySupabase
            .from('task_enrichments')
            .select('task_id, story_points, ai_hint, hint_sources')
            .in('workspace_id', taskWorkspaceIds)
        : Promise.resolve({ data: [], error: null as any }),

      metricsWorkspaceId
        ? supabase
            .from('workspace_settings')
            .select('story_points_config, flow_config, enable_cognitive_budget, velocity_window_days')
            .eq('workspace_id', metricsWorkspaceId)
            .single()
        : Promise.resolve({ data: null, error: null as any }),

      metricsWorkspaceId
        ? anySupabase
            .from('review_backlog')
            .select('reviewer_id, reviewer_name, review_count, workspace_id')
            .eq('workspace_id', metricsWorkspaceId)
        : Promise.resolve({ data: [], error: null as any }),

      metricsWorkspaceId
        ? anySupabase
            .from('stuck_tasks')
            .select('id, title, column, assigned_to, assignee_name, hours_stuck, workspace_id')
            .eq('workspace_id', metricsWorkspaceId)
        : Promise.resolve({ data: [], error: null as any }),

      metricsWorkspaceId
        ? anySupabase
            .from('orphan_blockers')
            .select('id, title, column, assigned_to, assignee_name, hours_blocked, workspace_id')
            .eq('workspace_id', metricsWorkspaceId)
        : Promise.resolve({ data: [], error: null as any }),

      metricsWorkspaceId
        ? anySupabase
            .from('pending_escalations')
            .select('id, title, escalation_reason, workspace_id, assigned_agent, hours_pending')
            .eq('workspace_id', metricsWorkspaceId)
        : Promise.resolve({ data: [], error: null as any }),

      sprintQueryWorkspaceIds.length > 0
        ? supabase
            .from('sprints')
            .select('*')
            .in('workspace_id', sprintQueryWorkspaceIds)
            .in('status', ['active', 'planning'])
            .order('created_at', { ascending: false })
        : Promise.resolve({ data: [], error: null as any }),

      // ONIT-92: «задача ждёт pull-агента» — вьюха, в tasks этого признака нет.
      // Идёт параллельно с остальными запросами (раньше — отдельный await
      // после основного блока и прибавлял задержку к каждой загрузке доски).
      taskWorkspaceIds.length > 0
        ? anySupabase
            .from('waiting_agent_tasks')
            .select('task_id')
            .in('workspace_id', taskWorkspaceIds)
        : Promise.resolve({ data: [], error: null as any }),
    ]);

    if (allWorkspaceWorkersResult.error) {
      console.error('my-data: all workers query error', allWorkspaceWorkersResult.error);
    }
    if (wsResult.error) {
      console.error('my-data: workspaces query error', wsResult.error);
    }
    if (taskResult.error) {
      console.error('my-data: tasks query error', taskResult.error);
      // Ошибка запроса задач НЕ должна превращаться в «успех с пустым
      // списком»: клиент применил бы [] и стёр доску (остались бы одни
      // заголовки). Отдаём 500 — клиент сохранит прежние данные и покажет
      // ошибку/повтор.
      return NextResponse.json({ error: 'tasks_query_failed' }, { status: 500 });
    }
    if (sprintResult.error) {
      console.error('my-data: sprints query error', sprintResult.error);
    }

    const rawTasks = taskResult.data || [];
    const taskIds = (rawTasks as unknown as Array<{ id: string }>).map((task) => task.id);
    const { data: reworkRows } = taskIds.length > 0
      ? await anySupabase
          .from('task_column_history')
          .select('task_id, from_column, to_column, moved_at')
          .in('task_id', taskIds)
          .eq('from_column', 'review')
          .eq('to_column', 'in_progress')
      : { data: [] as unknown[] };
    const workspaces = wsResult.data || [];
    const allWorkspaceWorkers = allWorkspaceWorkersResult.data || [];

    // Пользовательский статус участника живёт в profiles (общий на все доски):
    // подтягиваем его одним запросом по source_id людей. Агенты статусов не имеют.
    const humanSourceIds = [...new Set(
      (allWorkspaceWorkers as FlowMetricsWorker[])
        .filter((worker) => worker.type === 'human' && worker.source_id)
        .map((worker) => worker.source_id as string),
    )];
    const { data: statusRows } = humanSourceIds.length > 0
      ? await anySupabase.from('profiles').select('id, status').in('id', humanSourceIds)
      : { data: [] as unknown[] };
    const statusByProfile = new Map(
      ((statusRows ?? []) as Array<{ id: string; status: string | null }>).map((row) => [row.id, row.status]),
    );
    const workersWithStatus = (allWorkspaceWorkers as FlowMetricsWorker[]).map((worker) => ({
      ...worker,
      user_status:
        worker.type === 'human' && worker.source_id
          ? statusByProfile.get(worker.source_id) ?? null
          : null,
    }));

    // Выборка идёт по явному списку колонок, поэтому тип строки уже —
    // подмножество полной TasksRow; обогащению нужны только выбранные поля.
    const tasks: EnrichedTask[] = await enrichTaskRowsBatch(
      rawTasks as unknown as TasksRow[]
    );
    type EnrichmentRow = {
      task_id: string;
      story_points: number | null;
      ai_hint?: string | null;
      hint_sources?: unknown;
    };
    const enrichmentByTask = new Map(
      ((enrichmentResult.data ?? []) as EnrichmentRow[]).map((row) => [row.task_id, row]),
    );
    // ONIT-92: признак «задача ждёт pull-агента» приходит из вьюхи, а не из
    // tasks: в самой таблице его нет, и он меняется без записи в задачу.
    const waitingAgentRows = waitingAgentResult.data;
    const waitingAgentTaskIds = new Set(
      ((waitingAgentRows ?? []) as Array<{ task_id: string }>).map((row) => row.task_id),
    );
    const tasksWithStoryPoints: EnrichedTask[] = tasks.map((task) => {
      const enrichment = enrichmentByTask.get(task.id);
      return {
        ...task,
        story_points: enrichment?.story_points ?? null,
        ai_hint: typeof enrichment?.ai_hint === 'string' ? enrichment.ai_hint : null,
        hint_sources: Array.isArray(enrichment?.hint_sources)
          ? enrichment.hint_sources
          : [],
        waits_for_agent: waitingAgentTaskIds.has(task.id),
      };
    });

    const relevantTasks = metricsWorkspaceId
      ? tasksWithStoryPoints.filter((t: EnrichedTask) => t.workspace_id === metricsWorkspaceId)
      : tasksWithStoryPoints;

    const allSprints = (sprintResult.data as SprintsRow[] | null) ?? [];

    // Metrics: Р РЋРІР‚С™Р В РЎвЂўР В Р’В»Р РЋР Р‰Р В РЎвЂќР В РЎвЂў Р РЋР С“Р В РЎвЂ”Р РЋР вЂљР В РЎвЂР В Р вЂ¦Р РЋРІР‚С™ Р В Р’В°Р В РЎвЂќР РЋРІР‚С™Р В РЎвЂР В Р вЂ Р В Р вЂ¦Р В РЎвЂўР В РЎвЂ“Р В РЎвЂў (metrics) workspace
    const sprintsForMetrics = metricsWorkspaceId
      ? allSprints.filter((s) => s.workspace_id === metricsWorkspaceId)
      : [];

    const primarySprint = pickPrimarySprint(sprintsForMetrics);
    const sprintTaskStats = primarySprint
      ? getSprintTaskStats(relevantTasks, primarySprint.id)
      : { taskIds: [], doneTasks: 0 };
    const metrics = buildFlowMetrics({
      workspaceId: metricsWorkspaceId,
      tasks: relevantTasks as FlowMetricsTask[],
      workers: workersWithStatus,
      reviewBacklogRows: (reviewResult.data ?? []) as ReviewBacklogRow[],
      stuckTaskRows: (stuckResult.data ?? []) as StuckTaskRow[],
      orphanBlockerRows: (orphanResult.data ?? []) as OrphanBlockerRow[],
      pendingEscalationRows: (escalationResult.data ?? []) as PendingEscalationRow[],
      enableCognitiveBudget: (settingsResult.data as any)?.enable_cognitive_budget ?? true,
      storyPointsConfig: (settingsResult.data as any)?.story_points_config,
      enrichmentRows: (enrichmentResult.data ?? []) as {
        task_id: string;
        story_points: number | null;
      }[],
      reworkRows: ((reworkRows ?? []) as Array<{ task_id: string; from_column: string; to_column: string; moved_at: string }>).map((row) => ({ ...row, worker_id: relevantTasks.find((task) => task.id === row.task_id)?.assigned_to ?? '' })),
      velocityWindowDays: (settingsResult.data as any)?.velocity_window_days ?? 14,
      flowConfig: (settingsResult.data as any)?.flow_config ?? null,
      sprint: primarySprint ? {
        id: primarySprint.id,
        name: primarySprint.name || '',
        topic: primarySprint.goal || '',
        startDate: primarySprint.start_date || '',
        endDate: primarySprint.end_date || '',
        ...computeSprintDays(primarySprint.start_date, primarySprint.end_date),
        progress: 0,
        doneSP: 0,
        totalSP: primarySprint.capacity ?? 0,
        inProgress: 0,
        onReview: 0,
        isActive: primarySprint.status === 'active',
        ...sprintTaskStats,
      } : null,
      sprintEnabled: (settingsResult.data as any)?.story_points_config?.sprint_enabled === true,
    });

    // Per-workspace sprint summaries Р В РўвЂР В Р’В»Р РЋР РЏ BoardCard
    const sprintsByWorkspace = buildSprintsByWorkspace(allSprints);

    // Диагностика загрузки доски: сколько чего вернулось и за сколько.
    // «Пустая доска» (0 задач) и «висящая» загрузка — разные симптомы,
    // и без этих чисел их невозможно различить.
    console.log(
      `[my-data] profile=${profileId} workspaces=${workspaceIds.length} tasks=${rawTasks.length} sprints=${allSprints.length} metrics=${metrics ? 'ok' : 'none'} took=${Date.now() - startedAt}ms req=${requestedWorkspaceId ?? 'all'} partial=${isPartial ? 1 : 0}`
    );

    return NextResponse.json({
      success: true,
      data: {
        workers: userWorkers,
        allWorkspaceWorkers,
        workspaces,
        tasks: tasksWithStoryPoints,
        metrics,
        sprintsByWorkspace,
      },
    });
  } catch (err) {
    console.error('my-data: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}

/**
 * Сборка ответа доски из данных RPC-бандла (get_workspace_core +
 * get_workspace_metrics).
 *
 * Форма ответа та же, что на старом пути: те же поля, те же массивы, та же
 * функция buildFlowMetrics. Разница только в источнике данных — один вызов
 * функции вместо 12–19 сетевых кругов.
 */
function buildBundleBoardResponse(
  core: WorkspaceCoreBundle,
  metricsBundle: WorkspaceMetricsBundle | null,
  options: {
    requestedWorkspaceId?: string;
    isPartial?: boolean;
    startedAt: number;
    /** Метрики не пришли: помечаем тело, иначе потеря не видна. */
    metricsDegraded?: boolean;
  },
): NextResponse {
  const workspaceIds = core.workspace_ids ?? [];
  const metricsWorkspaceId =
    metricsBundle?.metrics_workspace_id ?? core.metrics_workspace_id ?? null;

  const userWorkers = core.user_workers ?? [];
  const allWorkspaceWorkers = (core.workers ?? []) as any[];
  const workspaces = core.workspaces ?? [];
  const allSprints = (core.sprints ?? []) as any[];

  // Пользовательский статус участника живёт в profiles (общий на все доски).
  const statusByProfile = new Map(
    (core.statuses ?? []).map((row) => [row.id, row.status] as const),
  );
  const workersWithStatus = allWorkspaceWorkers.map((worker) => ({
    ...worker,
    user_status:
      worker.type === 'human' && worker.source_id
        ? statusByProfile.get(worker.source_id) ?? null
        : null,
  }));

  const baseTasks = enrichTaskRowsBatchFromBundle(
    (core.tasks ?? []) as unknown as BundleTaskRow[],
  );
  const bundleEnrichmentByTask = new Map(
    (core.enrichments ?? []).map((row) => [row.task_id, row]),
  );
  const tasks = baseTasks.map((task) => {
    const enrichment = bundleEnrichmentByTask.get(task.id);
    return {
      ...task,
      story_points: enrichment?.story_points ?? task.story_points ?? null,
      ai_hint: typeof enrichment?.ai_hint === 'string' ? enrichment.ai_hint : null,
      hint_sources: Array.isArray(enrichment?.hint_sources)
        ? enrichment.hint_sources
        : [],
    };
  });
  const relevantTasks = metricsWorkspaceId
    ? tasks.filter((task) => task.workspace_id === metricsWorkspaceId)
    : tasks;

  const settings =
    (core.settings ?? []).find((row) => row.workspace_id === metricsWorkspaceId) ?? null;
  const sprintsForMetrics = metricsWorkspaceId
    ? allSprints.filter((sprint) => sprint.workspace_id === metricsWorkspaceId)
    : [];
  const primarySprint = pickPrimarySprint(sprintsForMetrics);
  const sprintTaskStats = primarySprint
    ? getSprintTaskStats(relevantTasks, primarySprint.id)
    : { taskIds: [], doneTasks: 0 };

  const metrics = metricsBundle
    ? buildFlowMetrics({
        workspaceId: metricsWorkspaceId,
        tasks: relevantTasks as FlowMetricsTask[],
        workers: workersWithStatus as FlowMetricsWorker[],
        reviewBacklogRows: (metricsBundle.sources.review_backlog ?? []) as unknown as ReviewBacklogRow[],
        stuckTaskRows: (metricsBundle.sources.stuck ?? []) as unknown as StuckTaskRow[],
        orphanBlockerRows: (metricsBundle.sources.orphan ?? []) as unknown as OrphanBlockerRow[],
        pendingEscalationRows: (metricsBundle.sources.escalations ?? []) as unknown as PendingEscalationRow[],
        enableCognitiveBudget: (settings as any)?.enable_cognitive_budget ?? true,
        storyPointsConfig: (settings as any)?.story_points_config,
        enrichmentRows: (core.enrichments ?? []) as {
          task_id: string;
          story_points: number | null;
        }[],
        reworkRows: (
          (core.rework ?? []) as Array<{
            task_id: string;
            from_column: string;
            to_column: string;
            moved_at: string;
          }>
        ).map((row) => ({
          ...row,
          worker_id:
            relevantTasks.find((task) => task.id === row.task_id)?.assigned_to ?? '',
        })),
        velocityWindowDays: (settings as any)?.velocity_window_days ?? 14,
        flowConfig: (settings as any)?.flow_config ?? null,
        sprint: primarySprint
          ? {
              id: primarySprint.id,
              name: primarySprint.name || '',
              topic: primarySprint.goal || '',
              startDate: primarySprint.start_date || '',
              endDate: primarySprint.end_date || '',
              ...computeSprintDays(primarySprint.start_date, primarySprint.end_date),
              progress: 0,
              doneSP: 0,
              totalSP: primarySprint.capacity ?? 0,
              inProgress: 0,
              onReview: 0,
              isActive: primarySprint.status === 'active',
              ...sprintTaskStats,
            }
          : null,
        sprintEnabled: (settings as any)?.story_points_config?.sprint_enabled === true,
      })
    : null;

  const sprintsByWorkspace = buildSprintsByWorkspace(allSprints);

  console.log(
    `[my-data] bundle profile=${core.profile_id} workspaces=${workspaceIds.length} tasks=${tasks.length} sprints=${allSprints.length} metrics=${metrics ? 'ok' : 'none'} took=${Date.now() - options.startedAt}ms req=${options.requestedWorkspaceId ?? 'all'} partial=${options.isPartial ? 1 : 0}`
  );

  return NextResponse.json({
    success: true,
    // Метка отдельная от degraded: флаг degraded в успешном ответе означает
    // «данных нет» и клиент отвергает такой ответ целиком, а метрики здесь
    // пришли — потеряла только метрика.
    ...(options.metricsDegraded ? { metrics_degraded: true } : {}),
    data: {
      workers: userWorkers,
      allWorkspaceWorkers: workersWithStatus,
      workspaces,
      tasks,
      metrics,
      sprintsByWorkspace,
    },
  });
}
