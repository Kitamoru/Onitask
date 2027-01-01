'use client';

import React, { Suspense, useEffect, useMemo, useCallback, useState, useRef } from 'react';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { FlowBoard, OnboardingModal, InviteModal, ColumnTasksSheet, TaskViewEdit, WorkerSheet, SwipeDebugPanel, ResultStepSheet, AgentConnectorSheet, AgentSheet } from '@/components/flowboard';
import { AttentionPrefetch, AttentionQueueSheet, AttentionWidget } from '@/components/attention';
import { TaskSearch } from '@/components/search';
import { StreamView } from '@/components/stream';
import { setSearchActive, setSearchFocused, useSearchActiveFlag } from '@/components/shared/SearchActiveContext';
import { BoardLoadingScreen } from '@/components/shared/BoardLoadingScreen';
import { BoardStuckScreen } from '@/components/shared/BoardStuckScreen';
import { reportScreenState } from '@/lib/screenReport';
import {
  boardBootMetricsSnapshot,
  noteDataPaint,
  noteEmptyFrame,
  noteNetworkPaint,
} from '@/lib/bootMetrics';
import { buildBoardStaleReport } from '@/lib/boardLoadReport';

/**
 * Через сколько мс «застревание» доски считается настоящим, а не обычной
 * загрузкой. Ниже этого отчёт не шлём: первый рендер всегда идёт до данных.
 */
const STUCK_REPORT_DELAY_MS = 8000;

/**
 * Через сколько мс «замороженная» доска считается замороженной: снимок на
 * экране, а свежие данные так и не пришли.
 */
const STALE_REPORT_DELAY_MS = 6000;

/**
 * Через сколько мс загрузки без результата показываем сообщение с кнопками.
 * До этого момента на экране загрузчик без надписей — если загрузка затянулась,
 * пользователь не должен смотреть на пустой тёмный экран.
 */
const BOARD_STUCK_MS = 8000;
import { BUILD_SHA } from '@/lib/buildInfo';
import type {
  SprintInfo,
  TaskStatusData,
  WorkerCardData,
  AgentCardData,
  TaskEntity,
  TaskSubmissionLink,
} from '@/types/flowboard';
import { uploadTaskAttachments, submitTask } from '@/lib/api/flow';
import { useQueryClient } from '@tanstack/react-query';
import { BOARD_COUNTS_QUERY_KEY } from '@/lib/api/boardCounts';
import { invalidateAttentionQueries } from '@/lib/api/attentionQuery';
import { useTelegramAuth } from '@/hooks/useTelegramAuth';
import { useTaskNavigator } from '@/hooks/useTaskNavigator';
import { useData } from '@/contexts/DataContext';
import { getPreferredView, setPreferredView } from '@/lib/viewPreference';
import { launchBoardParams, launchRoute } from '@/lib/launchTarget';
import { markPerf } from '@/lib/perf/timings';
import { withTelegramHash } from '@/lib/keepHash';
import {
  consumeTaskOpenIntent,
  isLaunchTaskConsumed,
  isLaunchWorkspaceConsumed,
  markLaunchTaskConsumed,
  markLaunchWorkspaceConsumed,
  subscribeTaskOpenIntent,
} from '@/lib/taskOpenIntent';
import { TelegramAuthErrorScreen } from '@/components/shared/TelegramAuthErrorScreen';
import { filterTasksForUser } from '@/lib/streamFilter';
import { findActiveWorkspaceWorkerId } from '@/lib/activeWorkspaceWorker';
import { formatWorkerRole } from '@/lib/roles';
import { getTaskPermission, getSubtaskPermission } from '@/lib/taskPermissions';
import { needsBoardCreation } from '@/lib/onboarding';
import { isReviewBypassBlocked, REVIEW_BYPASS_BLOCKED } from '@/lib/reviewDecision';
import { TASK_COLUMN_META, TASK_COLUMN_ORDER } from '@/lib/taskColumns';
import { isSubtask } from '@/lib/subtasks';
import { SubtaskViewSheet } from '@/components/flowboard/SubtaskViewSheet';
import { BoardDataErrorBanner } from '@/components/flowboard/BoardDataErrorBanner';
import { boardDataErrorText } from '@/lib/boardDataError';
import { useSubtaskMutations } from '@/components/flowboard/useSubtaskMutations';

// На клиенте layout-эффект выполняется ДО первой отрисовки кадра; на сервере
// безопасно деградирует в useEffect. Нужен, чтобы сброс скролла/view-режима не
// происходил после paint (иначе FlowBoard видимо дёргается при переходе).
const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? React.useLayoutEffect : useEffect;

// Сброс скролла при переходе на страницу
function useScrollReset() {
  useIsomorphicLayoutEffect(() => { window.scrollTo(0, 0); }, []);
}

function tasksToWorkerTaskList(tasks: TaskEntity[]): string[] {
  // Скрываем завершённые задачи из активного списка в карточках участников (ONIT-12)
  return tasks
    .filter((t) => t.column !== 'done')
    .slice(0, 3)
    .map((t) => {
    // Use task.full_id if available (already computed), otherwise fallback
    const fullId = t.full_id ?? (t.task_number ? `${t.workspace_prefix ?? 'TASK'}-${t.task_number}` : t.id.slice(0, 8));
    const title = t.title ?? 'Без названия';
    return `${fullId} · ${title.slice(0, 30)}${title.length > 30 ? '…' : ''}`;
  });
}

function FlowBoardPageContent() {
  useScrollReset();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { isLoading: authLoading, error: authError, data: authData, refresh: refreshAuth, initData: tgInitData } = useTelegramAuth();

  // Волна В5: корневой маршрут "/" рендерит доску напрямую, поэтому deep link
  // из Telegram (start_param -> launch_context) разбирается здесь, а не на
  // отдельном корневом экране. URL-параметры имеют приоритет: они явные.
  const launch = authData?.launch_context;
  const launchParams = launchBoardParams(launch);
  const launchOpenTaskId = launchParams.open_task_id ?? null;
  const launchCalendarRoute = launchRoute(launch);

  // Вид доски: ?view=stream в адресе важнее запомненного. Запомненный вид лежит
  // в localStorage, поэтому читаем его после монтирования — на сервере его нет,
  // и первый рендер обязан совпасть с гидратацией.
  const view = searchParams.get('view');
  const [preferredStream, setPreferredStream] = useState(false);
  const isStreamView = view === 'stream' || (view === null && preferredStream);

  const launchWorkspaceId = launchParams.workspace_id ?? null;
  // SUB-01: deep link на подзадачу. open_task_id при этом — id РОДИТЕЛЯ
  // (подзадачи на доске нет), а subtask_id помечает, что раскрыть внутри.
  const openSubtaskIdParam = searchParams.get('subtask_id') ?? launchParams.subtask_id;
  const taskTabParam = searchParams.get('tab') ?? launchParams.tab;
  const workspaceFromUrl = searchParams.get('workspace_id');
  const requestedWorkspaceId =
    workspaceFromUrl ?? (isLaunchWorkspaceConsumed() ? undefined : launchWorkspaceId);
  // Какое переключение доски уже запрошено (Ш4б): без этого ref эффект ниже
  // перезапускал бы setActiveWorkspace на каждом изменении состояния.
  const requestedWorkspaceSwitchRef = useRef<string | null>(null);
  // Когда переключение запросили: защёлка живёт недолго, иначе неудача
  // (например, таймаут initData) оставила бы ?workspace_id= в адресе навсегда.
  const requestedWorkspaceSwitchAtRef = useRef(0);
  // Ключ уже открытой задачи из URL/start_param: после открытия адрес чистится
  // через history.replaceState (без RSC-навигации), поэтому useSearchParams
  // может ещё ненадолго хранить старые параметры — ref не даёт открыть задачу
  // повторно при каждом обновлении списка задач.
  const appliedOpenTaskRef = useRef<string | null>(null);
  // Был ли в этом монтировании забран intent из «Стола» (он важнее старого
  // launch_context из deep link).
  const pendingIntentTakenRef = useRef(false);
  const launchOpenTaskIdRef = useRef<string | null>(null);
  launchOpenTaskIdRef.current = launchOpenTaskId;
  // Маршрут календаря применяем один раз.
  const appliedLaunchRouteRef = useRef<string | null>(null);

  // Онбординг без досок — редирект на страницу создания доски вместо модалки без отмены
  const needsOnboarding = !authLoading && !authError && needsBoardCreation(authData);
  const hasNavigatedRef = useRef(false);
  useEffect(() => {
    if (authLoading) return;
    if (hasNavigatedRef.current) return;
    if (needsOnboarding) {
      hasNavigatedRef.current = true;
      router.replace(withTelegramHash('/board/create'));
    }
  }, [authLoading, needsOnboarding, router]);

  // PERF-06: конец boot-фазы. Раньше метка ставилась на корневом экране перед
  // переходом на /flowboard; теперь корневой экран — это доска, поэтому метка
  // ставится здесь, когда авторизация получена.
  useEffect(() => {
    if (authLoading) return;
    markPerf('route:flowboard');
  }, [authLoading]);

  // Запомненный вид доски (localStorage) — читаем на клиенте до paint: на
  // сервере localStorage нет (SSR-ветка useEffect — no-op), поэтому гидратация
  // не расходится, а переключения FlowBoard→Stream после первого кадра нет.
  useIsomorphicLayoutEffect(() => {
    setPreferredStream(getPreferredView() === 'stream');
  }, []);

  // Deep link на календарь или его событие ведёт на другой маршрут.
  useEffect(() => {
    if (authLoading || !launchCalendarRoute) return;
    if (appliedLaunchRouteRef.current === launchCalendarRoute) return;
    appliedLaunchRouteRef.current = launchCalendarRoute;
    router.replace(withTelegramHash(launchCalendarRoute));
  }, [authLoading, launchCalendarRoute, router]);

  const { state, dispatch, loadBoardsData, setActiveWorkspace, firstLoadDone, dataError, dataStatus, isSwitchingWorkspace, snapshot } = useData();
  const { openTask } = useTaskNavigator();
  // BOARD-AGG: мутации задач (move/submit/review/delete) → агрегаты «Стола» протухают
  const queryClient = useQueryClient();
  // Троттл 5 с: каждая мутация инвалидирует агрегаты «Стола», при bulk-операциях
  // это шторм одинаковых запросов к /api/workspaces/board-counts (план нагрузки, шаг 6).
  const lastCountsInvalidateRef = useRef(0);
  const invalidateBoardCounts = useCallback(() => {
    const now = Date.now();
    if (now - lastCountsInvalidateRef.current < 5000) return;
    lastCountsInvalidateRef.current = now;
    void queryClient.invalidateQueries({ queryKey: BOARD_COUNTS_QUERY_KEY });
  }, [queryClient]);

  // Toggle between flowboard and stream views.
  // Волна В5: маршрут не меняем (pathname — текущий), вид переключаем через
  // состояние и параметр ?view=stream — так переключение не тянет переход на
  // другой маршрут.
  const toggleView = useCallback(() => {
    const next = !isStreamView;
    setPreferredView(next ? 'stream' : 'flowboard');
    setPreferredStream(next);
    router.push(next ? `${pathname}?view=stream` : pathname, { scroll: false });
  }, [isStreamView, pathname, router]);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showAttentionQueue, setShowAttentionQueue] = useState(false);
  // ONIT-105: на время поиска колонки статусов скрываются, виджет внимания остаётся.
  // Подписка только на searchActive: focus/blur поля поиска не перерисовывает
  // всю страницу (и все её шторки) в момент анимации клавиатуры.
  const searchActive = useSearchActiveFlag();
  // Stage 15: «Добавить агента» открывает форму коннектора (endpoint + key),
  // а не страницу MCP-ключей — см. AgentConnectorSheet.
  const [showAgentSheet, setShowAgentSheet] = useState(false);
  const [columnSheet, setColumnSheet] = useState<{ open: boolean; column: string | null; label: string; accentColor: string }>({
    open: false,
    column: null,
    label: '',
    accentColor: 'var(--color-accent-amber)',
  });
  const [selectedTask, setSelectedTask] = useState<TaskEntity | null>(null);
  const [taskSheetHistory, setTaskSheetHistory] = useState<TaskEntity[]>([]);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  // FILE-03: deep-link «Обсудить задачу» → открыть вкладку «Комментарии»
  const [openTaskTab, setOpenTaskTab] = useState<'general' | 'comments'>('general');
  // SUB-01: подзадача, ради которой открыли карточку родителя (deep link из TG).
  const [highlightedSubtaskId, setHighlightedSubtaskId] = useState<string | null>(null);
  // SUB-01: подзадача, которую надо не просто подсветить, а открыть. Отличается
  // от highlightedSubtaskId: deep link из TG подсвечивает строку, а тап по
  // подзадаче в стриме обязан открыть её шторку.
  const [openSubtaskId, setOpenSubtaskId] = useState<string | null>(null);
  // SUB-01: подзадача, открытая САМА ПО СЕБЕ из стрима — без карточки родителя
  // (решение владельца: один тап — один слой, закрыл — вернулся в стрим).
  const [standaloneSubtaskId, setStandaloneSubtaskId] = useState<string | null>(null);
  // SUBMIT-01: сдача исполнителя — шаг «Результат» открывается при переходе
  // в review/done из не-review колонки (backlog/in_progress → сдача).
  // review→done/review→in_progress сюда НЕ попадают (это ревью-решение).
  const [resultStep, setResultStep] = useState<{
    taskId: string;
    targetColumn: 'review' | 'done';
  } | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitUploadCount, setSubmitUploadCount] = useState(0);
  const [submitUploadTotal, setSubmitUploadTotal] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const resultTask = resultStep
    ? state.tasks.items.find((t) => t.id === resultStep.taskId) ?? null
    : null;
  // Задача, которую надо открыть после перехода из «Стола» (intent, не URL).
  const [pendingTaskOpen, setPendingTaskOpen] = useState<{
    taskId: string;
    tab?: 'general' | 'comments';
  } | null>(null);



  const openTaskSheet = useCallback(
    (task: TaskEntity, opts?: { tab?: string | null; highlightSubtaskId?: string | null }) => {
      setSelectedTask(task);
      setTaskSheetHistory([]);
      setOpenTaskTab(opts?.tab === 'comments' ? 'comments' : 'general');
      setHighlightedSubtaskId(opts?.highlightSubtaskId ?? null);
    },
    [],
  );

  const metrics = state.metrics.data;
  const tasks = state.tasks.items;

  // STREAM-01: персональный фильтр — stream показывает только задачи, созданные
  // пользователем, назначенные ему, на проверке у него (reviewer) или переданные
  // ему (handoff). FlowBoard по-прежнему получает весь список доски.
  const currentUserId = findActiveWorkspaceWorkerId(
    state.workers.items,
    authData?.profile_id,
    state.activeWorkspaceId,
    authData?.worker?.id,
  );
  const streamTasks = useMemo(
    () => filterTasksForUser(tasks, currentUserId),
    [tasks, currentUserId],
  );

  // SUB-01: доска показывает только самостоятельные задачи. Подзадача — не
  // карточка на доске, а пункт внутри задачи-родителя: отдельная колонка для
  // неё означала бы, что объём работы по задаче посчитан по пунктам.
  //
  // Фильтр здесь, а не в GET /api/tasks, намеренно: стрим подзадачи ПОКАЗЫВАЕТ
  // (исполнитель должен видеть «ваша подзадача»), и они нужны для поиска по
  // связанным задачам. Отрезать их на бэкенде значило бы отрезать их везде.
  const boardTasks = useMemo(() => tasks.filter((t) => !t.parent_task_id), [tasks]);

  // Переход из поиска/очереди «Стола»: intent приходит из модуля (не из URL),
  // поэтому нет query-параметров и очистки истории. Забираем один раз при
  // монтировании и слушаем, если Flow Board уже открыт.
  useEffect(() => {
    const take = () => {
      const intent = consumeTaskOpenIntent();
      if (!intent) return;
      pendingIntentTakenRef.current = true;
      markLaunchTaskConsumed(launchOpenTaskIdRef.current);
      markLaunchWorkspaceConsumed();
      setPendingTaskOpen({ taskId: intent.taskId, tab: intent.tab });
    };
    take();
    return subscribeTaskOpenIntent(take);
  }, []);

  useEffect(() => {
    if (!requestedWorkspaceId || authLoading || dataError) return;
    const isLaunchWorkspace = !workspaceFromUrl && launchWorkspaceId === requestedWorkspaceId;
    // Задачу из поиска «Стола» открываем в её доске: deep link из запуска
    // больше не должен перетягивать активную доску обратно.
    if (isLaunchWorkspace && pendingIntentTakenRef.current) {
      markLaunchWorkspaceConsumed();
      return;
    }
    const isMember = authData?.workspaces.some((workspace) => workspace.id === requestedWorkspaceId);
    if (!isMember) {
      if (isLaunchWorkspace) markLaunchWorkspaceConsumed();
      return;
    }
    // Ш4б: параметр workspace_id НЕ удаляем, пока переключение не подтверждено.
    // Раньше он стирался ДО setActiveWorkspace, а тот выходил без initData -
    // переход по deep-link терялся.
    if (state.activeWorkspaceId !== requestedWorkspaceId) {
      // Переключение просим один раз на цель: пока параметр в адресе,
      // эффект перезапускается на каждом изменении состояния. Через 15 с
      // защёлка снимается - иначе неудача оставила бы параметр навсегда.
      const switchRequestedAt = requestedWorkspaceSwitchAtRef.current;
      const switchRetryAllowed = Date.now() - switchRequestedAt > 15_000;
      if (
        requestedWorkspaceSwitchRef.current !== requestedWorkspaceId ||
        switchRetryAllowed
      ) {
        requestedWorkspaceSwitchRef.current = requestedWorkspaceId;
        requestedWorkspaceSwitchAtRef.current = Date.now();
        if (isLaunchWorkspace) markLaunchWorkspaceConsumed();
        void setActiveWorkspace(requestedWorkspaceId);
      }
      return;
    }
    if (isLaunchWorkspace) markLaunchWorkspaceConsumed();
    const params = new URLSearchParams(searchParams.toString());
    params.delete('workspace_id');
    const cleanQuery = params.toString();
    // Адрес чистим, только если он изменился: при входе по start_param в URL
    // ничего нет, и лишний replace = лишний RSC-запрос.
    if (cleanQuery !== searchParams.toString()) {
      router.replace(withTelegramHash(`${pathname}${cleanQuery ? '?' + cleanQuery : ''}`), { scroll: false });
    }
  }, [authData?.workspaces, authLoading, dataError, requestedWorkspaceId, router, searchParams, setActiveWorkspace, state.activeWorkspaceId, pathname, workspaceFromUrl, launchWorkspaceId]);

  useEffect(() => {
    const urlTaskId = searchParams.get('open_task_id');
    const urlTaskParam = searchParams.get('open_task');
    const fromUrl = Boolean(urlTaskId || urlTaskParam);
    const launchTaskId = fromUrl ? null : launchOpenTaskId;
    // Старый launch_context (deep link) не должен перебивать задачу из поиска
    // «Стола» и не должен открываться повторно при каждом возврате на доску.
    if (!fromUrl) {
      if (pendingIntentTakenRef.current) return;
      if (launchTaskId && isLaunchTaskConsumed(launchTaskId)) return;
    }
    const taskIdToOpen = fromUrl ? urlTaskId : launchTaskId;
    const taskParamToOpen = fromUrl ? urlTaskParam : null;
    const openTaskKey = taskIdToOpen
      ? `id:${taskIdToOpen}`
      : taskParamToOpen
        ? `full:${taskParamToOpen}`
        : null;
    if (!openTaskKey || !firstLoadDone || dataError) return;
    if (appliedOpenTaskRef.current === openTaskKey) return;

    const task = taskIdToOpen
      ? tasks.find((item) => item.id === taskIdToOpen)
      : tasks.find((item) => item.full_id === taskParamToOpen
        || (item.workspace_prefix && item.task_number
          ? `${item.workspace_prefix}-${item.task_number}`
          : null) === taskParamToOpen);
    if (!task) return;

    if (!fromUrl && launchTaskId) markLaunchTaskConsumed(launchTaskId);
    appliedOpenTaskRef.current = openTaskKey;
    openTaskSheet(task, { tab: taskTabParam, highlightSubtaskId: openSubtaskIdParam });
    const params = new URLSearchParams(searchParams.toString());
    params.delete('open_task');
    params.delete('open_task_id');
    params.delete('subtask_id');
    params.delete('tab');
    params.delete('source');
    const cleanQuery = params.toString();
    // Внешние ссылки с open_task_id (если остались) чистим обычным переходом:
    // после P0/P1 внутренние переходы из «Стола» идут через intent.
    if (cleanQuery !== searchParams.toString()) {
      router.replace(withTelegramHash(`${pathname}${cleanQuery ? '?' + cleanQuery : ''}`), { scroll: false });
    }
  }, [openSubtaskIdParam, taskTabParam, firstLoadDone, dataError, tasks, searchParams, router, pathname, openTaskSheet, launchOpenTaskId]);

  // Отложенное открытие задачи из «Стола»: ждём, пока задачи активной доски
  // окажутся в сторе (при смене доски загрузка уже awaited в openTask, но
  // подстраховываемся на случай гонки с обновлением состояния).
  useEffect(() => {
    if (!pendingTaskOpen || !firstLoadDone || dataError) return;
    const task = tasks.find((item) => item.id === pendingTaskOpen.taskId);
    if (!task) return;
    setPendingTaskOpen(null);
    openTaskSheet(task, { tab: pendingTaskOpen.tab });
  }, [pendingTaskOpen, firstLoadDone, dataError, tasks, openTaskSheet]);

  const sprintEnabled = metrics?.sprintEnabled ?? false;
  const sprint = useMemo<SprintInfo | undefined>(() => metrics?.sprint ?? undefined, [metrics]);

  const taskStatuses = useMemo<TaskStatusData[]>(() => {
    if (!metrics) return [];
    // Single source of truth: derive column counters from the same `boardTasks`
    // array that powers the bottom sheet, so both stay consistent during
    // optimistic moves. Считаем по boardTasks, а не по tasks: счётчик «в работе»
    // показывает объём по задачам, и подзадачи в него не входят (SUB-01).
    const countByColumn = (col: string) =>
      boardTasks.filter((t) => t.column === col).length;
    return TASK_COLUMN_ORDER.map((column) => {
      const count = countByColumn(column);
      const meta = TASK_COLUMN_META[column];
      return {
        id: column,
        label: meta.label,
        count,
        shapes: Math.min(count, 10),
        maxShapes: 10,
        color: meta.accent,
      };
    });
  }, [metrics, boardTasks]);

  const workers = useMemo<WorkerCardData[]>(() => {
    if (!metrics) return [];
    return metrics.workers
      .filter(w => w.type === 'human')
      .map(w => {
        const workerTasks = tasks.filter(t => {
          const isAssignee = t.assigned_to === w.id;
          const isReviewer = t.reviewer_id === w.id;
          if (isReviewer) return t.column === 'review';
          if (isAssignee) return t.column === 'in_progress' || t.column === 'review';
          return false;
        });
        return {
          id: w.id,
          displayName: w.display_name,
          cognitiveWeight: w.cognitive_load,
          spPerDay: w.sp_per_day ?? 0,
          trendUp: (w.sp_per_day ?? 0) > 0,
          activeDays: w.velocity_window_days ?? 14,
          velocityWindowDays: w.velocity_window_days,
          reworkCount: w.rework_count,
          reworkRate: w.rework_rate,
          completedTaskCount: w.completed_task_count,
          roleLabel: formatWorkerRole(w.role, w.role_title),
          role: w.role,
          roleTitle: w.role_title,
          overloaded: w.status === 'overloaded',
          tasks: tasksToWorkerTaskList(workerTasks),
          type: 'human',
          userStatus: w.user_status,
        } as WorkerCardData;
      });
  }, [metrics, tasks]);

  const agents = useMemo<AgentCardData[]>(() => {
    if (!metrics) return [];
    return metrics.workers
      .filter(w => w.type === 'agent')
      .map(w => {
        const workerTasks = tasks.filter(t => t.assigned_to === w.id);
        return {
          id: w.id,
          name: w.display_name,
          cognitiveWeight: w.cognitive_load,
          spPerDay: w.sp_per_day ?? 0,
          trendUp: (w.sp_per_day ?? 0) > 0,
          activeDays: w.velocity_window_days ?? 14,
          velocityWindowDays: w.velocity_window_days,
          reworkCount: w.rework_count,
          reworkRate: w.rework_rate,
          completedTaskCount: w.completed_task_count,
          throughput: w.throughput,
          pendingEscalations: w.pending_escalations,
          handoffCount: w.handoff_count,
          interpretationHint: w.interpretation_hint,
          roleLabel: 'AI-агент',
          role: w.role,
          roleTitle: w.role_title,
          overloaded: w.status === 'overloaded',
          tasks: tasksToWorkerTaskList(workerTasks),
        } as AgentCardData;
      });
  }, [metrics, tasks]);

  // Держим id, а не снимок объекта: метрики обновляются каждые 30с, и открытый
  // AgentSheet должен получать свежие throughput/эскалации/статус без переоткрытия.
  const selectedAgent = useMemo<AgentCardData | null>(
    () => (selectedAgentId ? agents.find((agent) => agent.id === selectedAgentId) ?? null : null),
    [agents, selectedAgentId],
  );

  // Участник тоже живёт по id: 30-секундный refresh метрик должен обновлять
  // открытый WorkerSheet (SP/день, возвраты, нагрузку, разделы), а не оставлять снимок.
  const selectedWorker = useMemo<WorkerCardData | null>(
    () => (selectedWorkerId ? workers.find((worker) => worker.id === selectedWorkerId) ?? null : null),
    [workers, selectedWorkerId],
  );

  // Сброс выбранных агента/участника при смене доски и если они пропали из метрик
  // (деактивированы/удалены) — иначе шит может reopen-нуться позже сам.
  useEffect(() => {
    setSelectedAgentId(null);
    setSelectedWorkerId(null);
  }, [state.activeWorkspaceId]);

  useEffect(() => {
    if (selectedAgentId && !selectedAgent) setSelectedAgentId(null);
  }, [selectedAgentId, selectedAgent]);

  useEffect(() => {
    if (selectedWorkerId && !selectedWorker) setSelectedWorkerId(null);
  }, [selectedWorkerId, selectedWorker]);

  // All assignable workers (humans + AI agents) for task assignment sheets
  const assignableWorkers = useMemo<WorkerCardData[]>(() => {
    if (!metrics) return [];
    return metrics.workers.map(w => {
      const workerTasks = tasks.filter(t => t.assigned_to === w.id);
      return {
        id: w.id,
        displayName: w.display_name,
        cognitiveWeight: w.cognitive_load,
        spPerDay: w.sp_per_day ?? 0,
        trendUp: (w.sp_per_day ?? 0) > 0,
        activeDays: w.velocity_window_days ?? 14,
        velocityWindowDays: w.velocity_window_days,
        reworkCount: w.rework_count,
        reworkRate: w.rework_rate,
        completedTaskCount: w.completed_task_count,
        roleLabel: w.type === 'agent' ? 'AI-агент' : formatWorkerRole(w.role, w.role_title),
        role: w.role,
        roleTitle: w.role_title,
        overloaded: w.status === 'overloaded',
        tasks: tasksToWorkerTaskList(workerTasks),
        type: w.type,
      } as WorkerCardData;
    });
  }, [metrics, tasks]);

  const handleColumnClick = useCallback((column: string, label: string, accentColor: string) => {
    setColumnSheet({ open: true, column, label, accentColor });
  }, []);

    const handleColumnSheetClose = useCallback(() => {
    setColumnSheet((prev) => ({ ...prev, open: false }));
  }, []);

  const handleWorkerClick = useCallback((worker: WorkerCardData) => {
    setSelectedWorkerId(worker.id);
  }, []);


  const handleTaskTap = useCallback((taskId: string) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    setTaskSheetHistory([]);

    // SUB-01: тап по подзадаче открывает СРАЗУ шторку подзадачи, без карточки
    // родителя (решение владельца). Один тап — один слой: закрыл шторку, вернулся
    // в стрим, а не закрывал ещё и родителя. Перехода на родителя не теряем — он
    // есть по тапу на блок «Контекст» внутри шторки.
    if (isSubtask(task)) {
      const parent = task.parent_task_id
        ? tasks.find((t) => t.id === task.parent_task_id)
        : undefined;
      if (parent) {
        setStandaloneSubtaskId(task.id);
        return;
      }
      // Родителя нет в сторе (гонка с Realtime или фильтр) — падаем на прежнее
      // поведение: карточка самой подзадачи. Мёртвый тап хуже.
    }

    setStandaloneSubtaskId(null);
    setOpenSubtaskId(null);
    setHighlightedSubtaskId(null);
    setSelectedTask(task);
  }, [tasks]);

  /** Открыть задачу без навигации, если она уже на активной доске. */
  const openTaskOnBoard = useCallback((taskId: string, workspaceId: string | null | undefined): boolean => {
    if (!workspaceId || workspaceId !== state.activeWorkspaceId) return false;
    if (!state.tasks.items.some((task) => task.id === taskId)) return false;
    handleTaskTap(taskId);
    return true;
  }, [handleTaskTap, state.activeWorkspaceId, state.tasks.items]);

  const handleRelatedTaskOpen = useCallback((taskId: string) => {
    const target = tasks.find((task) => task.id === taskId);
    if (!target || !selectedTask) return;
    setTaskSheetHistory((previous) => previous.at(-1)?.id === selectedTask.id
      ? previous
      : [...previous, selectedTask]);
    setSelectedTask(target);
  }, [selectedTask, tasks]);

  const handleTaskSheetBack = useCallback(() => {
    setTaskSheetHistory((previous) => {
      const next = [...previous];
      const previousTask = next.pop();
      if (previousTask) setSelectedTask(previousTask);
      return next;
    });
  }, []);

  const handleTaskSheetClose = useCallback(() => {
    setSelectedTask(null);
    setTaskSheetHistory([]);
    // Подсветка подзадачи живёт только ради deep link: при ручном закрытии
    // карточки она бы осталась висеть на следующей открытой задаче.
    setHighlightedSubtaskId(null);
    setOpenSubtaskId(null);
    setStandaloneSubtaskId(null);
  }, []);

  const handleSubtaskSheetClose = useCallback(() => {
    // Запрос на открытие одноразовый: иначе при следующем открытии родителя
    // шторка подзадачи распахнулась бы снова сама.
    setOpenSubtaskId(null);
  }, []);

  /**
   * SUB-01: сдача подзадачи идёт через тот же `resultStep` + `ResultStepSheet`,
   * что и у задачи. Обработчик один на оба случая — иначе цикл загрузки
   * файлов и вызов `submitTask` пришлось бы дублировать в двух точках
   * монтирования шторки (внутри карточки родителя и отдельно из стрима).
   */
  const handleSubtaskSubmitRequest = useCallback(
    (subtaskId: string, targetColumn: 'review' | 'done') => {
      setSubmitError(null);
      setResultStep({ taskId: subtaskId, targetColumn });
    },
    [],
  );

  // ─── Подзадача, открытая сама по себе из стрима ────────────────────────────
  // Всё это ДО раннего return (~строка 619): хук после него нарушил бы
  // rules-of-hooks — ровно та ошибка, из-за которой taskPermissionFor сделан
  // обычной функцией.
  // Роль в активном воркспейсе. Объявлена здесь, а не рядом с canRevoke:
  // права для standalone-шторки нужны в хуке до раннего return. Константа
  // чистая (ни хука, ни побочного эффекта), поэтому перенос безопасен — и поиск
  // остаётся в одном месте вместо копии внутри useMemo.
  const activeWs = authData?.workspaces?.find(
    (w) => w.id === state.activeWorkspaceId,
  );

  const standaloneSubtask = useMemo(
    () =>
      standaloneSubtaskId
        ? tasks.find((t) => t.id === standaloneSubtaskId) ?? null
        : null,
    [tasks, standaloneSubtaskId],
  );
  const standaloneParent = useMemo(
    () =>
      standaloneSubtask?.parent_task_id
        ? tasks.find((t) => t.id === standaloneSubtask.parent_task_id) ?? null
        : null,
    [tasks, standaloneSubtask],
  );
  // Права считаем по подзадаче с наследованием от родителя — тот же
  // контракт, что у блока «Подзадачи» (getSubtaskPermission, тот же модуль,
  // что у Route Handler): владение наследуется от родителя, плюс собственный
  // исполнитель подзадачи может её править/двигать (сдавать).
  const standalonePermission = useMemo(
    () =>
      standaloneSubtask && standaloneParent
        ? getSubtaskPermission(
            {
              created_by: standaloneSubtask.created_by ?? null,
              assigned_to: standaloneSubtask.assigned_to ?? null,
              column: standaloneSubtask.column ?? 'backlog',
            },
            {
              created_by: standaloneParent.created_by ?? null,
              assigned_to: standaloneParent.assigned_to ?? null,
            },
            { workerId: currentUserId, role: activeWs?.role },
          )
        : null,
    [standaloneSubtask, standaloneParent, currentUserId, activeWs?.role],
  );
  // ONIT-91 / UC-03: 409 version_conflict — перечитываем доску, чтобы
  // показать актуальное состояние (колонка/версия задачи с сервера).
  const handleVersionConflict = useCallback(() => {
    if (!state.activeWorkspaceId) return;
    void loadBoardsData(state.activeWorkspaceId, { partial: true, force: true });
  }, [loadBoardsData, state.activeWorkspaceId]);
  const standaloneMutations = useSubtaskMutations(
    standaloneParent?.id,
    undefined,
    handleVersionConflict,
  );

  const handleTaskStateChange = useCallback((state: import('@/types/taskRelations').AffectedTaskState) => {
    const affected = tasks.find((task) => task.id === state.id);
    if (affected) {
      dispatch({
        type: 'PATCH_TASK',
        payload: {
          ...affected,
          is_blocked: state.is_blocked,
          version: state.version,
          updated_at: state.updated_at,
        },
      });
    }
    setSelectedTask((current) => current?.id === state.id
      ? { ...current, is_blocked: state.is_blocked, version: state.version, updated_at: state.updated_at }
      : current);
    invalidateBoardCounts();
  }, [dispatch, invalidateBoardCounts, tasks]);

  const refreshMetrics = useCallback(async (options?: { force?: boolean }) => {
    const force = options?.force ?? false;
    if (!state.activeWorkspaceId) return;
    // TTL check: only refetch if data is older than 30 seconds.
    // force=true bypasses the TTL — used after sprint mutations (create/edit/activate/delete)
    // so the UI reflects the new state immediately instead of waiting for the next interval.
    const lastUpdated = state.metrics.lastUpdated ?? 0;
    const ageMs = Date.now() - lastUpdated;
    if (!force && ageMs < 30000) return; // Data is still fresh (reduced from 60s to 30s for snappier UX)
    try {
      await loadBoardsData(state.activeWorkspaceId, { partial: true, force });
    } catch (err) {
      console.error('Refresh metrics error:', err);
    }
  }, [loadBoardsData, state.activeWorkspaceId, state.metrics.lastUpdated]);

  // Callback for after invite/boarding — forces a full metrics refresh so new colleagues appear
  const handleBoardCreate = useCallback(async () => {
    await refreshMetrics({ force: true });
  }, [refreshMetrics]);

  // Refresh metrics periodically (30s interval with TTL check)
  React.useEffect(() => {
    const interval = setInterval(() => {
      refreshMetrics();
    }, 30000); // every 30s
    return () => clearInterval(interval);
  }, [refreshMetrics]);

  // Обновление при возврате в приложение. Без force: TTL решает сам,
  // нужны ли данные (было force - каждый возврат в приложение полностью
  // перезагружал доску, это лишний запрос my-data на каждое открытие).
  React.useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshMetrics();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [refreshMetrics]);

  // Optimistic move task with rollback + version sync (INV-09).
  const handleMoveTask = useCallback(
    async (taskId: string, newColumn: string) => {
      if (!state.activeWorkspaceId) return;
      const task = state.tasks.items.find((t) => t.id === taskId);
      const originalColumn = task?.column;
      // TASK-PERM: перемещение = PATCH с полем column, поэтому право на него
      // то же, что на редактирование (автор / исполнитель / owner+admin).
      // Проверяем ДО оптимистичного обновления: иначе карточка сначала уедет,
      // потом вернётся, и это выглядит как «ничего не произошло».
      if (task && !taskPermissionFor(task).canEdit) {
        alert('Задача не ваша: двигать её может автор, исполнитель или администратор доски');
        return;
      }
      // REV-02: ревьюер назначен — мимо него в «Сделано» не ходим, даже если
      // право на редактирование есть (его проходит и исполнитель). Иначе
      // система отчиталась бы о согласовании, которого не было.
      if (
        task &&
        newColumn === 'done' &&
        isReviewBypassBlocked(task, {
          workerId: currentUserId,
          role: activeWs?.role,
        })
      ) {
        alert(REVIEW_BYPASS_BLOCKED);
        return;
      }
      // SUBMIT-01: сдача исполнителя — переход в review/done из НЕ-review колонки
      // открывает шаг «Результат» (колонку НЕ двигаем, пока сдача не принята).
      // review→done/review→in_progress сюда не попадают (это ревью-решение, REV-01).
      if (
        task &&
        (newColumn === 'review' || newColumn === 'done') &&
        originalColumn !== 'review' &&
        originalColumn !== newColumn
      ) {
        setSubmitError(null);
        setResultStep({ taskId, targetColumn: newColumn });
        return;
      }
      // Optimistic local update: move the task in the shared `tasks` array immediately
      // so column counters and the bottom sheet stay consistent without waiting for realtime.
      if (task) {
        // Preserve full_id and workspace_prefix during optimistic update.
        // Guard: если задача не найдена в сторе — не диспатчим PATCH_TASK,
        // чтобы не ронять reducer невалидным payload.
        dispatch({ type: 'PATCH_TASK', payload: { ...task, column: newColumn, full_id: task.full_id, workspace_prefix: task.workspace_prefix } });
      } else {
        console.warn('[Optimistic Swipe] Task not found in store, skipping optimistic update:', taskId);
      }
      try {
        const res = await fetch(`/api/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            column: newColumn,
            expected_version: task?.version,
            init_data: tgInitData,
          }),
        });
        const result = await res.json();
        if (!res.ok) {
          const failure = new Error(result.error || 'Failed to move task') as Error & {
            code?: string;
            status?: number;
          };
          failure.code = typeof result.code === 'string' ? result.code : undefined;
          failure.status = res.status;
          throw failure;
        }
        // Sync server-confirmed state (fresh version, moved_to_column_at, etc.)
        if (result.task) {
          dispatch({ type: 'PATCH_TASK', payload: result.task });
          invalidateBoardCounts();
        }
      } catch (err) {
        console.error('[Optimistic Swipe] Move task failed:', err);
        // Rollback: return task to its original column so UI stays truthful.
        if (task && originalColumn) {
          dispatch({ type: 'PATCH_TASK', payload: { ...task, column: originalColumn, full_id: task.full_id, workspace_prefix: task.workspace_prefix } });
        }
        const conflict =
          (err as { code?: string; status?: number })?.code === 'version_conflict' ||
          (err as { status?: number })?.status === 409;
        if (conflict) {
          // ONIT-91 / UC-03: 409 — перечитываем задачу и показываем актуальное состояние.
          handleVersionConflict();
          alert('Задача уже изменена другим участником — показано актуальное состояние.');
        }
      }
    },
    [state.activeWorkspaceId, state.tasks.items, tgInitData, dispatch, handleVersionConflict, invalidateBoardCounts],
  );

  // SUBMIT-01: финальный шаг сдачи — файлы по одному (прогресс uploadCount/uploadTotal),
  // затем submit_task (миг. 082): атомарно submission (с привязкой файлов) + move.
  // Результат сабмита — обогащённый task (как в PATCH) → синк стора.
  const handleResultSubmit = useCallback(
    async (payload: { bodyText: string; files: File[]; links: TaskSubmissionLink[]; edited: boolean }) => {
      if (!resultStep || !state.activeWorkspaceId) return;
      const { taskId, targetColumn } = resultStep;
      const currentTask = state.tasks.items.find((t) => t.id === taskId);
      setSubmitBusy(true);
      setSubmitError(null);
      try {
        // 1. Загрузка файлов (в памяти были до этого — в БД пишем только по сабмиту)
        const attachmentIds: string[] = [];
        const files = payload.files ?? [];
        if (files.length > 0) {
          setSubmitUploadTotal(files.length);
          for (let i = 0; i < files.length; i++) {
            setSubmitUploadCount(i);
            const up = await uploadTaskAttachments(taskId, [files[i]]);
            if (up.error || !up.attachments.length) {
              throw new Error(up.error || 'Не удалось загрузить файл');
            }
            attachmentIds.push(up.attachments[0].id);
          }
          setSubmitUploadCount(files.length);
        }
        // 2. Сдача (RPC service-only через Route Handler)
        const res = await submitTask(taskId, {
          target_column: targetColumn,
          body_text: payload.bodyText,
          links: payload.links,
          attachment_ids: attachmentIds,
          expected_version: currentTask?.version ?? undefined,
          edited: payload.edited,
        });
        if ('error' in res) throw new Error(res.error);
        // 3. Синк подтверждённого состояния
        if (res.task?.id) {
          dispatch({ type: 'PATCH_TASK', payload: res.task });
          invalidateBoardCounts();
        }
        // SUB-01: список подзадач родителя живёт под своим query-ключом, и
        // PATCH_TASK его не трогает — без инвалидации колонка в списке осталась
        // бы прежней, и сдача выглядела бы несработавшей.
        const submitted = state.tasks.items.find((t) => t.id === taskId);
        if (submitted?.parent_task_id) {
          void queryClient.invalidateQueries({
            queryKey: ['task-subtasks', submitted.parent_task_id],
          });
        }
        setResultStep(null);
        void refreshMetrics({ force: true });
      } catch (err) {
        console.error('[ResultStep] submit failed:', err);
        setSubmitError(err instanceof Error ? err.message : 'Не удалось сдать задачу');
      } finally {
        setSubmitBusy(false);
        setSubmitUploadCount(0);
        setSubmitUploadTotal(0);
      }
    },
    [
      resultStep,
      state.activeWorkspaceId,
      state.tasks.items,
      dispatch,
      refreshMetrics,
      invalidateBoardCounts,
      queryClient,
    ],
  );


  // Loading state — wait for auth + first server load to complete
  // This ensures sprint data from DB is available before rendering FlowBoard.
  // Лоадер — только когда показывать нечего: при переходе между досками
  // данные уже в сторе, и доска рисуется сразу, без вспышки лоадера.
  const hasBoardData = state.tasks.items.length > 0 || !!state.metrics.data;

  // ДИАГНОСТИКА ЧЁРНОГО ЭКРАНА. Этот блок — полноэкранный #0A0A0A с лоадером:
  // когда доска не нарисовалась, пользователь видит чёрный экран, и по
  // симптому его не отличить от «протухшего бандла». Сообщаем на сервер, что
  // именно застряло (авторизация / первая загрузка / пустой ответ / ошибка) —
  // иначе причину приходится угадывать.
  React.useEffect(() => {
    if (hasBoardData) return;
    if (firstLoadDone && dataStatus !== 'error') return;
    // Отчитываемся только если «застревание» держится дольше задержки: первый
    // рендер всегда идёт ДО данных (authLoading=true), и отчёт на нём был бы
    // ложной тревогой — приложение в норме грузит доску за доли секунды.
    const timer = setTimeout(() => {
      reportScreenState({
        reason: 'board-stuck',
        build: BUILD_SHA,
        authLoading,
        authError: authError ?? null,
        firstLoadDone,
        dataStatus,
        dataError: dataError ?? null,
        tasks: state.tasks.items.length,
        metrics: !!state.metrics.data,
      });
    }, STUCK_REPORT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    hasBoardData,
    authLoading,
    authError,
    firstLoadDone,
    dataStatus,
    dataError,
    state.tasks.items.length,
    state.metrics.data,
  ]);

  // ДИАГНОСТИКА «ЗАМОРОЖЕННОЙ» ДОСКИ. Снимок на экране - это не данные, а
  // картинка: если свежие данные не пришли, человек смотрит на старую доску и
  // не понимает, что она не обновляется. Отчёт board-stuck про это молчит -
  // он срабатывает только когда данных нет вовсе, а здесь они есть, просто
  // старые. ФАКТ (21.12.2026, логи Production): снимок на экране, board-fresh
  // не приходит, снимок не перезаписывается - сервер отдавал 223 задачи за
  // 78-107 мс, а экран оставался на старой картинке.
  React.useEffect(() => {
    if (!snapshot) return;
    // Сеть уже ответила, что обновиться не удалось (snapshot.stale) -
    // это отдельный случай, о нём говорит сам снимок.
    if (snapshot.stale) return;
    const timer = setTimeout(() => {
      const metrics = boardBootMetricsSnapshot();
      reportScreenState({
        build: BUILD_SHA,
        ...buildBoardStaleReport({
          snapshotAgeMs: Date.now() - snapshot.savedAt,
          boardLoads: metrics.boardLoads,
          loadsWithInitData: metrics.loadsWithInitData,
          tasks: state.tasks.items.length,
        }),
      });
    }, STALE_REPORT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [snapshot, state.tasks.items.length]);
  // В0-инструментация: «пустой кадр» (доска нарисована, карточек нет) и
  // момент появления данных. По этим двум числам в логах видно, был ли
  // «промах» доски на конкретном открытии и сколько он длился.
  const emptyFrameSeenRef = useRef(false);
  const paintReportedRef = useRef(false);
  React.useEffect(() => {
    const emptyBoard =
      !hasBoardData && !authLoading && firstLoadDone && !dataError && dataStatus !== 'error';
    if (emptyBoard && !emptyFrameSeenRef.current) {
      emptyFrameSeenRef.current = true;
      noteEmptyFrame();
      reportScreenState({
        reason: 'board-empty',
        build: BUILD_SHA,
        ...boardBootMetricsSnapshot(),
      });
    }
    if (!emptyBoard) emptyFrameSeenRef.current = false;
    if (hasBoardData && !paintReportedRef.current) {
      paintReportedRef.current = true;
      // В3: источник первых данных - сеть или снимок доски.
      noteDataPaint(
        Date.now(),
        snapshot ? 'snapshot' : 'network',
        snapshot ? Math.max(0, Date.now() - snapshot.savedAt) : null,
      );
      reportScreenState({
        reason: 'board-paint',
        build: BUILD_SHA,
        ...boardBootMetricsSnapshot(),
      });
    }
  }, [hasBoardData, authLoading, firstLoadDone, dataError, dataStatus, snapshot]);

  // Загрузка без результата: через BOARD_STUCK_MS показываем сообщение с
  // кнопками вместо бесконечного экрана загрузки без надписей.
  const boardLoading = !hasBoardData && (authLoading || (!firstLoadDone && !dataError));
  const [boardStuck, setBoardStuck] = React.useState(false);
  React.useEffect(() => {
    if (!boardLoading) {
      setBoardStuck(false);
      return;
    }
    const timer = setTimeout(() => setBoardStuck(true), BOARD_STUCK_MS);
    return () => clearTimeout(timer);
  }, [boardLoading]);

  // В3: снимок показали -> сеть пришла и заменила его (снимок снят).
  // Отдельный отчёт: по логам видно, что доска обновилась, а не осталась
  // снимком.
  const snapshotSeenRef = useRef(false);
  const freshReportedRef = useRef(false);
  React.useEffect(() => {
    if (snapshot) {
      snapshotSeenRef.current = true;
      return;
    }
    if (!snapshotSeenRef.current || freshReportedRef.current) return;
    freshReportedRef.current = true;
    // Данные из сети на экране - отдельный момент (первая отрисовка могла
    // быть снимком, и loadToPaintMs из-за этого занижен).
    noteNetworkPaint();
    reportScreenState({
      reason: 'board-fresh',
      build: BUILD_SHA,
      ...boardBootMetricsSnapshot(),
    });
  }, [snapshot]);

  // Deep link на задачу: не найдена или нет доступа.
  if (authData?.launch_error) {
    return <TelegramAuthErrorScreen launchError />;
  }

  // Ошибка авторизации. Раньше этот экран жил на корневом маршруте (/).
  if (authError) {
    return <TelegramAuthErrorScreen error={authError} />;
  }

  if (boardStuck) {
    // Загрузка затянулась: сообщение и кнопки вместо тёмного экрана без надписей.
    return (
      <BoardStuckScreen
        onRetry={() => {
          setBoardStuck(false);
          void loadBoardsData(state.activeWorkspaceId ?? undefined);
        }}
      />
    );
  }

  if (!hasBoardData && (authLoading || (!firstLoadDone && !dataError))) {
    // Экран загрузки — тот же оверлей, что и глобальный (BoardLoadingScreen).
    // Раньше здесь был собственный полноэкранный экран с другим лоадером:
    // когда глобальный оверлей снимался раньше, чем доска готова,
    // пользователь видел смену одной картинки на другую.
    return <BoardLoadingScreen />;
  }

  // Data error state — first load failed, show retry option
  // Показываем и после первой загрузки: если смена доски оборвалась, стор уже
  // очищен, и без этого пользователь видел бы пустую доску без объяснения.
  if (dataStatus === 'error') {
    return (
      <div
        className="flex flex-col items-center justify-center h-full min-h-dvh px-4"
        style={{ backgroundColor: '#0A0A0A' }}
      >
        <div className="text-center max-w-sm">
          <p style={{ color: '#EF4444', fontFamily: 'system-ui', marginBottom: '16px' }}>
            Ошибка загрузки данных доски
          </p>
          <button
            onClick={() => refreshMetrics({ force: true })}
            style={{
              fontFamily: 'system-ui',
              fontSize: '14px',
              padding: '8px 16px',
              borderRadius: '8px',
              backgroundColor: '#F59E0B',
              color: '#0A0A0A',
              border: 'none',
              cursor: 'pointer',
              fontWeight: '600',
            }}
          >
            Повторить
          </button>
        </div>
      </div>
    );
  }

  const currentDate = new Date().toLocaleDateString('ru-RU', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  // Онбординг — по состоянию (нет досок), а не по is_new_user: прерванный
  // онбординг обязан показываться снова, а is_new_user становится false уже
  // на втором запуске. Защита от редиректа при ошибке авторизации — внутри
  // needsBoardCreation (authData === null → false).
  // Вычисляем роль текущего пользователя в активном воркспейсе
  const canRevoke = activeWs?.role === 'owner' || activeWs?.role === 'admin';
  const workspaceName = activeWs?.name ?? '';

  // TASK-PERM: права на запись в конкретную задачу (тот же чистый модуль, что
  // использует Route Handler — UI и сервер считают права одинаково).
  // Нужны, чтобы карточки read-only участника выглядели как правило, а не как
  // «ничего не происходит»: перемещение/редактирование отключены заранее.
  // Намеренно обычная функция, а не useCallback: getTaskPermission — дешёвая
  // чистая функция, а хук здесь стоял бы ПОСЛЕ ранних return (rules-of-hooks).
  const taskPermissionFor = (task: Pick<TaskEntity, 'created_by' | 'assigned_to' | 'column'>) =>
    getTaskPermission(task, { workerId: currentUserId, role: activeWs?.role });

  return (
    <>
      {snapshot ? (
        <div
          role="status"
          className="fixed left-0 right-0 top-0 z-40 flex justify-center pointer-events-none"
        >
          <div
            className="mt-2 rounded-full px-3 py-1"
            style={{
              backgroundColor: 'var(--color-bg-surface)',
              border: '1px solid var(--color-line)',
              color: 'var(--color-text-muted)',
              fontFamily: 'var(--font-family-display)',
              fontSize: 'var(--text-body-sm)',
            }}
          >
            {snapshot.stale ? 'Не удалось обновить доску' : 'Обновляется…'}
          </div>
        </div>
      ) : null}
      {dataError ? (
        <BoardDataErrorBanner
          message={boardDataErrorText(dataError) ?? ''}
          onRetry={() => refreshMetrics({ force: true })}
        />
      ) : null}
      {isStreamView ? (
        <StreamView
          key={state.activeWorkspaceId || 'default'}
          tasks={streamTasks}
          currentDate={currentDate.charAt(0).toUpperCase() + currentDate.slice(1)}
          evaluation={metrics?.evaluation ?? {
            storyPointsEnabled: false,
            cognitiveWeightEnabled: false,
            storyPointValues: [1, 2, 3, 5, 8],
            hoursPerSp: {},
          }}
          cognitiveWeight={metrics?.evaluation?.cognitiveWeightEnabled ? (metrics.workers.find((worker) => worker.id === currentUserId)?.cognitive_load ?? 0) : 0}
          loadStatus={metrics?.evaluation?.cognitiveWeightEnabled && (metrics.workers.find((worker) => worker.id === currentUserId)?.cognitive_load ?? 0) >= 3 ? 'Перегружен' : 'Свободен'}
          loading={isSwitchingWorkspace}
          onRefresh={(options: { force?: boolean } | undefined) => refreshMetrics(options ?? { force: true })}
          onMoveTask={handleMoveTask}
          onTaskTap={handleTaskTap}
          onToggleView={toggleView}
          workspaceId={state.activeWorkspaceId}
          initData={tgInitData}
        />
      ) : (
        <FlowBoard
          key={state.activeWorkspaceId || 'default'}
          title="Флоу задач"
          currentDate={currentDate.charAt(0).toUpperCase() + currentDate.slice(1)}
          sprintEnabled={sprintEnabled}
          sprint={sprint}
          attentionSlot={
            <AttentionWidget
              scope="workspace"
              workspaceId={state.activeWorkspaceId ?? undefined}
              onOpen={() => setShowAttentionQueue(true)}
            />
          }
          searchSlot={
            <TaskSearch
              scope="workspace"
              workspaceId={state.activeWorkspaceId ?? undefined}
              onActiveChange={setSearchActive}
              onFocusChange={setSearchFocused}
              onOpenTask={(hit) => {
                // Поиск на Flow Board ищет по активной доске: задача уже в сторе,
                // открываем её напрямую. Раньше здесь был router.replace с
                // open_task_id + второй replace для очистки адреса — две
                // RSC-навигации и мигание на каждом переходе из поиска.
                if (openTaskOnBoard(hit.id, hit.workspace_id)) return;
                if (hit.workspace_id === state.activeWorkspaceId) {
                  void loadBoardsData(hit.workspace_id, { partial: true, force: true });
                  return;
                }
                void openTask({
                  taskId: hit.id,
                  workspaceId: hit.workspace_id,
                  source: 'search',
                });
              }}
            />
          }
          searchActive={searchActive}
          taskStatuses={taskStatuses}
          workers={workers}
          evaluation={metrics?.evaluation ?? {
             storyPointsEnabled: false,
             cognitiveWeightEnabled: false,
             storyPointValues: [1, 2, 3, 5, 8],
             hoursPerSp: {},
           }}
           agents={agents}
          loading={isSwitchingWorkspace}
          onAddWorker={() => setShowInviteModal(true)}
          onAddAgent={() => setShowAgentSheet(true)}
          onRefresh={(options: { force?: boolean } | undefined) => refreshMetrics(options ?? { force: true })}
          onBoardCreate={handleBoardCreate}
          initData={tgInitData}
          workspaceId={state.activeWorkspaceId ?? undefined}
          currentUserRole={activeWs?.role}
          onColumnClick={handleColumnClick}
          onWorkerClick={(worker) => {
            handleWorkerClick(worker);
            // Свежие метрики участника сразу при открытии шита.
            void refreshMetrics({ force: true });
          }}
          onAgentClick={(agent) => {
            setSelectedAgentId(agent.id);
            // Свежий статус сразу при открытии шита, не дожидаясь 30-секундного тика.
            void refreshMetrics({ force: true });
          }}
          onToggleView={toggleView}
        />
      )}

      {/* Префетч счётчика по активной доске: виджет читает тот же ключ кэша,
          поэтому к его отрисовке очередь уже загружена. */}
      <AttentionPrefetch
        scope="workspace"
        workspaceId={state.activeWorkspaceId ?? undefined}
      />

      <AttentionQueueSheet
        open={showAttentionQueue}
        onClose={() => setShowAttentionQueue(false)}
        scope="workspace"
        workspaceId={state.activeWorkspaceId ?? undefined}
        onOpenTask={(item) => {
          if (!item.task_id) return;
          if (openTaskOnBoard(item.task_id, item.workspace_id)) return;
          void openTask({
            taskId: item.task_id,
            workspaceId: item.workspace_id,
            source: 'attention_queue',
          });
        }}
        onTaskChanged={() => {
          invalidateBoardCounts();
          void refreshMetrics({ force: true });
        }}
      />

      {/* Invite modal for adding colleagues */}
      <InviteModal
        open={showInviteModal}
        onClose={() => {
          setShowInviteModal(false);
          // After closing invite modal, refresh FlowBoard data to show new colleagues
          handleBoardCreate();
        }}
        workspaceId={state.activeWorkspaceId}
        initData={tgInitData}
      />

      {/* Stage 15: добавление внешнего агента (endpoint + API Key) */}
      <AgentConnectorSheet
        open={showAgentSheet}
        onClose={() => setShowAgentSheet(false)}
        workspaceId={state.activeWorkspaceId ?? null}
        onCreated={() => {
          // Коннектор + воркер созданы → обновляем борду, чтобы агент появился
          // в секции «Агенты» и стал доступен как исполнитель.
          handleBoardCreate();
        }}
      />

      {/* Column tasks bottom sheet */}
        <ColumnTasksSheet
          open={columnSheet.open}
          onClose={handleColumnSheetClose}
          column={columnSheet.column}
          title={columnSheet.label}
          tasks={boardTasks}
          accentColor={columnSheet.accentColor}
          onMoveTask={handleMoveTask}
          canMoveTask={(taskId) => {
            const t = state.tasks.items.find((item) => item.id === taskId);
            return t ? taskPermissionFor(t).canEdit : true;
          }}
          onTaskTap={handleTaskTap}
        />

                        {/* Task view/edit bottom sheet.

            `stacked={!!selectedWorker || columnSheet.open}` — задача, открытая
            из шторки воркера или из списка задач колонки, рисуется ПОВЕРХ неё:
            у всех `BottomSheet` общий z-index 60, а порталы в body появляются в
            порядке первого открытия, поэтому без `stacked` карточка могла лечь
            ПОД открытой шторкой (кнопка выглядит рабочей, а ничего не
            открывается — тот же класс бага, что дважды уезжал с
            `WorkerSelectSheet`). Сами шторки-источники при этом не закрываются:
            по закрытию задачи возвращаемся к списку/участнику.

            Комментарий живёт здесь, а не в списке атрибутов: JSX-выражения-
            комментарии внутри него недопустимы (tsc: «'...' expected»). */}
                <TaskViewEdit
          open={!!selectedTask}
          onClose={handleTaskSheetClose}
          task={selectedTask}
          workers={assignableWorkers}
          availableTasks={tasks}
          mode="view"
          initialTab={openTaskTab}
          onOpenTask={handleRelatedTaskOpen}
          highlightSubtaskId={highlightedSubtaskId}
          openSubtaskId={openSubtaskId}
          onSubtaskSheetClose={handleSubtaskSheetClose}
          onSubtaskSubmitRequest={handleSubtaskSubmitRequest}
          onBack={handleTaskSheetBack}
          canGoBack={taskSheetHistory.length > 0}
          onTaskStateChange={handleTaskStateChange}
          onVersionConflict={handleVersionConflict}
          stacked={!!selectedWorker || columnSheet.open}
          onSave={(updatedTask) => {
            dispatch({ type: 'PATCH_TASK', payload: updatedTask });
            invalidateBoardCounts();
            handleTaskSheetClose();
          }}
          onDelete={(taskId) => {
            // Optimistic: remove from state immediately so UI updates instantly
            dispatch({ type: 'REMOVE_TASK', payload: taskId });
            invalidateBoardCounts();
            handleTaskSheetClose();
          }}
          onMoveTask={handleMoveTask}
          onReviewResolved={(updatedTask) => {
            dispatch({ type: 'PATCH_TASK', payload: updatedTask });
            // review решение закрывает карточку — задача уже сменила колонку.
            invalidateBoardCounts();
            invalidateAttentionQueries(queryClient);
            handleTaskSheetClose();
          }}
          evaluation={metrics?.evaluation ?? {
            storyPointsEnabled: false,
            cognitiveWeightEnabled: false,
            storyPointValues: [1, 2, 3, 5, 8],
            hoursPerSp: {},
          }}
          currentUserId={currentUserId}
        />

        {/* SUBMIT-01: шаг «Результат» — сдача исполнителя (backlog/in_progress → review/done) */}
        <ResultStepSheet
          open={!!resultStep}
          task={resultTask}
          targetColumn={resultStep?.targetColumn ?? null}
          submitting={submitBusy}
          uploadCount={submitUploadCount}
          uploadTotal={submitUploadTotal}
          error={submitError}
          onSubmit={handleResultSubmit}
          onClose={() => {
            setSubmitError(null);
            setResultStep(null);
          }}
        />

                                {/* SUB-01: шторка подзадачи из стрима. Монтируется ВСЕГДА, а `open`
            приходит отдельно: BottomSheet проигрывает переход `--sheet-y`
            100%→0px только когда open меняется false→true на УЖЕ смонтированном
            компоненте. Условный рендер монтировал бы её сразу с open=true, и
            шторка просто возникала бы без анимации — ровно то, что было.

            Порядок в DOM: объявлена выше WorkerSheet, у BottomSheet общий z-index. */}
        <SubtaskViewSheet
          open={
            !!standaloneSubtask &&
            !!standaloneParent &&
            !!standalonePermission
          }
          onClose={() => setStandaloneSubtaskId(null)}
          subtask={standaloneSubtask}
          parent={standaloneParent}
          assignee={
            assignableWorkers.find(
              (w) => w.id === standaloneSubtask?.assigned_to,
            ) ?? null
          }
          workers={assignableWorkers}
          canEdit={standalonePermission?.canEdit ?? false}
          canDelete={standalonePermission?.canDelete ?? false}
          currentUserId={currentUserId}
          currentUserRole={activeWs?.role}
          onPatch={standaloneMutations.patchSubtask}
          onDelete={standaloneMutations.deleteSubtask}
          onRequestSubmit={handleSubtaskSubmitRequest}
          onReviewResolved={() => {
            if (standaloneParent) {
              void queryClient.invalidateQueries({
                queryKey: ['task-subtasks', standaloneParent.id],
              });
            }
          }}
          onOpenParent={
            standaloneSubtask && standaloneParent
              ? () => {
                  setStandaloneSubtaskId(null);
                  setHighlightedSubtaskId(standaloneSubtask.id);
                  setSelectedTask(standaloneParent);
                }
              : undefined
          }
        />

                                {/* Worker bottom sheet (Figma 622:29869 / 622:30273) */}
        <WorkerSheet
          open={!!selectedWorker}
          onClose={() => setSelectedWorkerId(null)}
          worker={selectedWorker}
          evaluation={metrics?.evaluation ?? {
             storyPointsEnabled: false,
             cognitiveWeightEnabled: false,
             storyPointValues: [1, 2, 3, 5, 8],
             hoursPerSp: {},
           }}
           tasks={tasks}
          sprint={sprint}
          workspaceId={state.activeWorkspaceId ?? undefined}
          workspaceName={workspaceName}
          canRevoke={canRevoke}
          currentWorkerId={currentUserId}
          onTaskTap={handleTaskTap}
          onRevokeSuccess={() => {
            setSelectedWorkerId(null);
            void refreshMetrics({ force: true });
          }}
          onSaveSuccess={() => {
            // Live-объект обновится из workers после refresh; AccessTab синхронизирует поля
            // по worker.id/role/roleTitle, поэтому форма не сбрасывается.
            void refreshMetrics({ force: true });
          }}
          workspaceWorkers={workers}
          onTransferSuccess={() => refreshMetrics({ force: true })}
          onLeaveSuccess={() => {
            // Signal boards page to skip TTL and reload immediately
            if (typeof window !== 'undefined') {
              sessionStorage.setItem('boards-needs-refresh', Date.now().toString());
            }
            router.push('/boards');
          }}
        />

        <AgentSheet
          open={!!selectedAgent}
          onClose={() => setSelectedAgentId(null)}
          agent={selectedAgent}
          tasks={tasks}
          workspaceId={state.activeWorkspaceId ?? null}
          canManage={canRevoke}
          onSaved={() => refreshMetrics({ force: true })}
          onOpenTask={(taskId) => {
            setSelectedAgentId(null);
            if (openTaskOnBoard(taskId, state.activeWorkspaceId)) return;
            void openTask({ taskId, workspaceId: state.activeWorkspaceId!, source: 'agent_sheet' });
          }}
        />

        {/* Debug panel for swipe logging (development only) */}
        {process.env.NODE_ENV === 'development' && (
          <SwipeDebugPanel compact />
        )}
    </>
  );
}

export default function FlowBoardPage() {
  // useSearchParams must be wrapped in a Suspense boundary to allow static
  // prerendering of this route (and the global /404 / _not-found pages).
  return (
    <Suspense fallback={<BoardLoadingScreen />}>
      <FlowBoardPageContent />
    </Suspense>
  );
}