'use server';

/**
 * POST /api/workspaces/board-counts — lightweight per-board aggregates for /boards.
 *
 * BOARD-AGG: карточки «Стола» — производная read-модель, а не пересчёт сырых задач
 * на клиенте. Возвращает counts по колонкам per workspace, riskData (people/
 * processes/escalations), состав команд и активные спринты — константный payload
 * независимо от числа задач. Пересчёт: при мутациях задач клиент инвалидирует
 * queryKey ['board-counts'] (React Query), плюс страховочный refetch.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { authenticateRequest, authenticateTelegramOnly } from '../../../../../lib/api-auth';
import { buildSprintsByWorkspace } from '../../../../lib/sprintSummary';
import {
  callBundleRpc,
  isBundleRpcEnabled,
  RPC_BUNDLE_FN,
  type BoardCountsBundle,
} from '../../../../../lib/server/rpcBundle';
import { recordBoardUnavailable } from '../../../../../lib/server/rpcMetrics';
import { BOARD_UNAVAILABLE_CODE } from '@/lib/boardDataError';

/** Пустой ответ «Стола» — доска без досок (и облегчённый ответ при degraded). */
const EMPTY_BOARD_COUNTS = {
  counts: {},
  members: {},
  riskData: { people: 0, processes: 0, escalations: 0 },
  riskBreakdown: {
    people: [],
    processes: { reviewBacklog: [], stuck: [], orphanBlockers: [] },
    escalations: [],
  },
  cognitiveWeightEnabledByWorkspace: {},
  sprintsByWorkspace: {},
};

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  try {
    const body = await req.json();
    const initData = body.init_data as string | undefined;

    const supabase = createServerClient();
    const anySupabase = supabase as any;

    // Набор данных для сборки ответа: старый путь и RPC-путь дают одно и то же.
    let workspaceIds: string[] = [];
    let taskData: any[] = [];
    let memberData: any[] = [];
    let sprintData: any[] = [];
    let settingsData: any[] = [];
    let reviewData: any[] = [];
    let stuckData: any[] = [];
    let orphanData: any[] = [];
    let escalationData: any[] = [];
    let bundleLoaded = false;

    // ─── Новый путь (RPC-бандл, шаг 2 техплана нагрузки) ───────────────────
    if (isBundleRpcEnabled()) {
      const telegramAuth = await authenticateTelegramOnly(initData);
      if (!telegramAuth.authenticated) {
        return NextResponse.json(
          { error: telegramAuth.error || 'Не авторизован' },
          { status: telegramAuth.status || 401 },
        );
      }

      const outcome = await callBundleRpc<BoardCountsBundle>(
        RPC_BUNDLE_FN.boardCounts,
        {
          p_telegram_id: telegramAuth.telegramId,
          // NULL = «все мои доски»; список досок приходит в ответе функции.
          p_workspace_ids: null,
        },
        anySupabase,
      );

      if (outcome.status === 'degraded') {
        // Тяжёлый старый путь не выполняем (breaker/временная ошибка). Но
        // пустые счётчики с кодом 200 не отдаём: клиент принял бы их за
        // «счётчиков нет» и затерел бы прежние. 503 + код — клиент оставит
        // прежние цифры и покажет баннер.
        console.error(`[board-counts] bundle degraded code=${outcome.code}`);
        recordBoardUnavailable('board-counts');
        return NextResponse.json(
          { success: false, error: BOARD_UNAVAILABLE_CODE, degraded: true },
          { status: 503 },
        );
      }

      if (outcome.status === 'ok') {
        const bundle = outcome.data;
        workspaceIds = bundle.workspace_ids ?? [];
        taskData = bundle.tasks ?? [];
        memberData = bundle.members ?? [];
        sprintData = bundle.sprints ?? [];
        settingsData = bundle.settings ?? [];
        reviewData = bundle.review_backlog ?? [];
        stuckData = bundle.stuck ?? [];
        orphanData = bundle.orphan ?? [];
        escalationData = bundle.escalations ?? [];
        bundleLoaded = true;

        if (workspaceIds.length === 0) {
          return NextResponse.json({ success: true, data: EMPTY_BOARD_COUNTS });
        }
      }
      // status === 'fallback' → один откат на старый путь (ниже).
    }

    // ─── Старый путь (без изменений; при BUNDLE_RPC_ENABLED=false) ──────────
    if (!bundleLoaded) {
      const auth = await authenticateRequest(initData);
      if (!auth.authenticated) {
        return NextResponse.json(
          { error: auth.error || 'Не авторизован' },
          { status: auth.status || 401 },
        );
      }

      const profileId = auth.profileId!;

      const { data: userWorkersData, error: userWorkersError } = await supabase
        .from('workers')
        .select('workspace_id')
        .eq('source_id', profileId)
        .eq('is_active', true);

      if (userWorkersError) {
        console.error('board-counts: user workers query error', userWorkersError);
        return NextResponse.json({ error: 'database_error' }, { status: 500 });
      }

      workspaceIds = (userWorkersData || [])
        .map((w: { workspace_id: string | null }) => w.workspace_id)
        .filter((id: string | null | undefined): id is string => Boolean(id));

      if (workspaceIds.length === 0) {
        return NextResponse.json({
          success: true,
          data: EMPTY_BOARD_COUNTS,
        });
      }

      const [taskResult, memberResult, sprintResult, settingsResult, reviewResult, stuckResult, orphanResult, escalationResult] = await Promise.all([
        supabase
          .from('tasks')
          .select('workspace_id, column, assigned_to, reviewer_id, cognitive_weight, is_inbox, parent_task_id')
          .in('workspace_id', workspaceIds)
          // SUB-01: подзадачи — не самостоятельные задачи (миграция 140).
          // Без фильтра «Стол» считал бы пункты работы как задачи, и «В очереди» /
          // «Сделано» на карточке доски расходились бы с колонками доски.
          .is('parent_task_id', null),
        supabase
          .from('workers')
          .select('id, workspace_id, type, display_name')
          .in('workspace_id', workspaceIds)
          .eq('is_active', true),
        supabase
          .from('sprints')
          .select('workspace_id, name, goal, status, start_date, end_date')
          .in('workspace_id', workspaceIds)
          .in('status', ['active', 'planning'])
          .order('created_at', { ascending: false }),
        supabase
          .from('workspace_settings')
          .select('workspace_id, enable_cognitive_budget')
          .in('workspace_id', workspaceIds),
        anySupabase.from('review_backlog').select('workspace_id, reviewer_id, review_count').in('workspace_id', workspaceIds),
        anySupabase.from('stuck_tasks').select('workspace_id, id, title, assigned_to').in('workspace_id', workspaceIds),
        anySupabase.from('orphan_blockers').select('workspace_id, id, title, hours_blocked').in('workspace_id', workspaceIds),
        anySupabase.from('pending_escalations').select('workspace_id, id, title, escalation_reason').in('workspace_id', workspaceIds),
      ]);

      if (taskResult.error) {
        console.error('board-counts: tasks query error', taskResult.error);
      }
      if (memberResult.error) {
        console.error('board-counts: members query error', memberResult.error);
      }
      if (sprintResult.error) {
        console.error('board-counts: sprints query error', sprintResult.error);
      }

      taskData = taskResult.data || [];
      memberData = memberResult.data || [];
      sprintData = sprintResult.data || [];
      settingsData = settingsResult.data || [];
      reviewData = reviewResult.data || [];
      stuckData = stuckResult.data || [];
      orphanData = orphanResult.data || [];
      escalationData = escalationResult.data || [];
    }

    type TaskAggRow = {
      workspace_id: string | null;
      column: string | null;
      assigned_to: string | null;
      reviewer_id: string | null;
      cognitive_weight: number | null;
      is_inbox: boolean;
      /** SUB-01: непустой = строка подзадачи, в счётчиках колонок её нет. */
      parent_task_id: string | null;
    };
    type MemberRow = { id: string | null; workspace_id: string | null; type: string | null };

    const zeroStats = () => ({ inQueue: 0, inWork: 0, onReview: 0, done: 0 });
    const counts: Record<string, { inQueue: number; inWork: number; onReview: number; done: number }> = {};
    for (const wsId of workspaceIds) counts[wsId] = zeroStats();

    const peopleByWorkspace = new Map<string, Set<string>>();
    const peopleBreakdownByWorkspace = new Map<string, Array<{
      worker_id: string;
      workspace_id: string;
      display_name: string;
      cognitive_load: number;
      attention_risk_score: number;
      risk_level: 'ok' | 'warning' | 'critical';
    }>>();
    const reviewBacklogByWorkspace = new Map<string, Array<{
      workspace_id: string;
      reviewer_id: string;
      reviewer_name: string | null;
      review_count: number;
    }>>();
    const stuckByWorkspace = new Map<string, Array<{
      workspace_id: string;
      id: string;
      title: string;
      assigned_to: string | null;
      hours_stuck: number | null;
    }>>();
    const orphanBlockersByWorkspace = new Map<string, Array<{
      workspace_id: string;
      id: string;
      title: string;
      hours_blocked: number | null;
    }>>();
    const processByWorkspace = new Map<string, number>();
    const reviewReviewersByWorkspace = new Map<string, Set<string>>();
    const escalationByWorkspace = new Map<string, number>();
    const cognitiveBudgetEnabled = new Map<string, boolean>(
      (settingsData as Array<{ workspace_id: string; enable_cognitive_budget: boolean | null }>)
        .map((row) => [row.workspace_id, row.enable_cognitive_budget !== false]),
    );
    const humanWorkers = memberData as MemberRow[];

    for (const t of taskData as TaskAggRow[]) {
      if (!t.workspace_id || !counts[t.workspace_id]) continue;
      // Подзадачи не самостоятельные задачи (миграция 140): в счётчиках
      // колонок их нет — иначе «Стол» и сама доска показывали бы разные числа.
      if (t.parent_task_id) continue;
      if (t.column === 'backlog') counts[t.workspace_id].inQueue++;
      else if (t.column === 'in_progress') counts[t.workspace_id].inWork++;
      else if (t.column === 'review') counts[t.workspace_id].onReview++;
      else if (t.column === 'done') counts[t.workspace_id].done++;
    }

    for (const row of reviewData) {
      const workspaceId = (row as { workspace_id: string }).workspace_id;
      const reviewerId = (row as { reviewer_id: string | null }).reviewer_id;
      if (!workspaceId || !reviewerId) continue;
      const reviewers = reviewReviewersByWorkspace.get(workspaceId) ?? new Set<string>();
      reviewers.add(reviewerId);
      reviewReviewersByWorkspace.set(workspaceId, reviewers);
      const backlog = reviewBacklogByWorkspace.get(workspaceId) ?? [];
      backlog.push({
        workspace_id: workspaceId,
        reviewer_id: reviewerId,
        reviewer_name: null,
        review_count: Number((row as { review_count: number }).review_count ?? 0),
      });
      reviewBacklogByWorkspace.set(workspaceId, backlog);
    }
    for (const workspaceId of workspaceIds) {
      processByWorkspace.set(workspaceId, (processByWorkspace.get(workspaceId) ?? 0) + (reviewReviewersByWorkspace.get(workspaceId)?.size ?? 0));
    }
    for (const row of stuckData) {
      const workspaceId = (row as { workspace_id: string }).workspace_id;
      if (!workspaceId) continue;
      processByWorkspace.set(workspaceId, (processByWorkspace.get(workspaceId) ?? 0) + 1);
      const stuck = stuckByWorkspace.get(workspaceId) ?? [];
      stuck.push({
        workspace_id: workspaceId,
        id: (row as { id: string }).id,
        title: (row as { title: string }).title,
        assigned_to: (row as { assigned_to: string | null }).assigned_to ?? null,
        hours_stuck: null,
      });
      stuckByWorkspace.set(workspaceId, stuck);
    }
    for (const row of orphanData) {
      const workspaceId = (row as { workspace_id: string }).workspace_id;
      if (!workspaceId) continue;
      processByWorkspace.set(workspaceId, (processByWorkspace.get(workspaceId) ?? 0) + 1);
      const orphan = orphanBlockersByWorkspace.get(workspaceId) ?? [];
      orphan.push({
        workspace_id: workspaceId,
        id: (row as { id: string }).id,
        title: (row as { title: string }).title,
        hours_blocked: (row as { hours_blocked: number | null }).hours_blocked ?? null,
      });
      orphanBlockersByWorkspace.set(workspaceId, orphan);
    }
    for (const row of escalationData) {
      const workspaceId = (row as { workspace_id: string }).workspace_id;
      if (workspaceId) escalationByWorkspace.set(workspaceId, (escalationByWorkspace.get(workspaceId) ?? 0) + 1);
    }

    const cognitiveLoadByWorker = new Map<string, number>();
    for (const task of taskData as TaskAggRow[]) {
      if (task.is_inbox) continue;
      // Нагрузку наследует родитель (миграция 140): подзадача не добавляет
      // когнитивного веса отдельно, иначе исполнитель «перегружен» дважды.
      if (task.parent_task_id) continue;
      if (task.column === 'in_progress' && task.assigned_to) {
        cognitiveLoadByWorker.set(task.assigned_to, (cognitiveLoadByWorker.get(task.assigned_to) ?? 0) + Math.max(0, Number(task.cognitive_weight ?? 0)));
      }
      if (task.column === 'review' && task.reviewer_id) {
        cognitiveLoadByWorker.set(task.reviewer_id, (cognitiveLoadByWorker.get(task.reviewer_id) ?? 0) + Math.max(0, Number(task.cognitive_weight ?? 0)));
      }
    }
    for (const worker of humanWorkers) {
      if (worker.type !== 'human' || !worker.workspace_id || !worker.id) continue;
      if (cognitiveBudgetEnabled.get(worker.workspace_id) === false) continue;
      const cognitiveLoad = cognitiveLoadByWorker.get(worker.id) ?? 0;
      if (cognitiveLoad >= 3) {
        const set = peopleByWorkspace.get(worker.workspace_id) ?? new Set<string>();
        set.add(worker.id);
        peopleByWorkspace.set(worker.workspace_id, set);
        const breakdown = peopleBreakdownByWorkspace.get(worker.workspace_id) ?? [];
        breakdown.push({
          worker_id: worker.id,
          workspace_id: worker.workspace_id,
          display_name: worker.id,
          cognitive_load: cognitiveLoad,
          attention_risk_score: 0,
          risk_level: 'ok',
        });
        peopleBreakdownByWorkspace.set(worker.workspace_id, breakdown);
      }
    }

    const riskPeople = new Set<string>();
    let riskProcesses = 0;
    let riskEscalations = 0;
    const allPeopleBreakdown: Array<{
      worker_id: string;
      workspace_id: string;
      display_name: string;
      cognitive_load: number;
      attention_risk_score: number;
      risk_level: 'ok' | 'warning' | 'critical';
    }> = [];
    const allReviewBacklog: Array<{
      workspace_id: string;
      reviewer_id: string;
      reviewer_name: string | null;
      review_count: number;
    }> = [];
    const allStuck: Array<{
      workspace_id: string;
      id: string;
      title: string;
      assigned_to: string | null;
      hours_stuck: number | null;
    }> = [];
    const allOrphanBlockers: Array<{
      workspace_id: string;
      id: string;
      title: string;
      hours_blocked: number | null;
    }> = [];
    const allEscalations: Array<{
      workspace_id: string;
      id: string;
      title: string;
      escalation_reason: string | null;
      assigned_to: string | null;
    }> = [];
    for (const workspaceId of workspaceIds) {
      for (const workerId of peopleByWorkspace.get(workspaceId) ?? []) riskPeople.add(`${workspaceId}:${workerId}`);
      riskProcesses += processByWorkspace.get(workspaceId) ?? 0;
      riskEscalations += escalationByWorkspace.get(workspaceId) ?? 0;
      for (const p of peopleBreakdownByWorkspace.get(workspaceId) ?? []) allPeopleBreakdown.push(p);
      for (const r of reviewBacklogByWorkspace.get(workspaceId) ?? []) allReviewBacklog.push(r);
      for (const s of stuckByWorkspace.get(workspaceId) ?? []) allStuck.push(s);
      for (const o of orphanBlockersByWorkspace.get(workspaceId) ?? []) allOrphanBlockers.push(o);
    }
    for (const row of escalationData) {
      allEscalations.push({
        workspace_id: row.workspace_id,
        id: row.id,
        title: row.title,
        escalation_reason: row.escalation_reason,
        assigned_to: row.assigned_to,
      });
    }
    const members: Record<string, { humans: number; agents: number }> = {};
    for (const wsId of workspaceIds) members[wsId] = { humans: 0, agents: 0 };
    for (const w of memberData as MemberRow[]) {
      if (!w.workspace_id || !members[w.workspace_id]) continue;
      if (w.type === 'agent') members[w.workspace_id].agents++;
      else members[w.workspace_id].humans++;
    }

    // Диагностика: карточки «Стола» собираются здесь — по этим числам
    // видно, доехали ли данные до доски или запрос завис.
    console.log(
      `[board-counts] workspaces=${workspaceIds.length} tasks=${taskData.length} sprints=${sprintData.length} took=${Date.now() - startedAt}ms`
    );

    return NextResponse.json({
      success: true,
      data: {
        counts,
        members,
        riskData: { people: riskPeople.size, processes: riskProcesses, escalations: riskEscalations },
        riskBreakdown: {
          people: allPeopleBreakdown,
          processes: {
            reviewBacklog: allReviewBacklog,
            stuck: allStuck,
            orphanBlockers: allOrphanBlockers,
          },
          escalations: allEscalations,
        },
        cognitiveWeightEnabledByWorkspace: Object.fromEntries(
          workspaceIds.map((workspaceId) => [workspaceId, cognitiveBudgetEnabled.get(workspaceId) !== false]),
        ),
        sprintsByWorkspace: buildSprintsByWorkspace(sprintData),
      },
    });
  } catch (err) {
    console.error('board-counts: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
