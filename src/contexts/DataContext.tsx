'use client';

import React, {
  createContext,
  useContext,
  useReducer,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Database } from '../../types/supabase';
import type { FlowMetricsResponse } from '../types/flowboard';
import type { TaskEntity } from '@/types/flowboard';
import { getClient } from '@/lib/supabase/client';
import { useTelegramAuth } from '@/hooks/useTelegramAuth';
import {
  buildFullId,
  parentTaskNumberFor,
  resolveFullId,
} from '@/lib/realtime/tasks';
import { BOARD_COUNTS_QUERY_KEY, fetchBoardCounts } from '@/lib/api/boardCounts';
import { invalidateAttentionQueries } from '@/lib/api/attentionQuery';
import { createLatestLoadGuard } from '@/lib/latestLoadGuard';
import {
  NoInitDataError,
  createBoardLoader,
  shouldApplyBoardResult,
  type BoardPayload,
} from '@/lib/boardLoader';
import { deriveDataStatus, type DataStatus } from '@/lib/dataStatus';
import { noteBoardLoadAttempt, noteSnapshotWrite } from '@/lib/bootMetrics';
import { buildBoardLoadReport } from '@/lib/boardLoadReport';
import { reportScreenState } from '@/lib/screenReport';
import { BUILD_SHA } from '@/lib/buildInfo';
import {
  INIT_DATA_WAIT_TIMEOUT_MS,
  initDataWaitExpired,
  shouldStartBoardLoad,
} from '@/lib/boardLoadPolicy';
import {
  readBoardSnapshot,
  writeBoardSnapshot,
} from '@/lib/boardSnapshot';

/**
 * Defensive helper: гарантирует наличие full_id/workspace_prefix в TaskEntity.
 * Сервер — источник правды, но если какой-либо endpoint вернёт задачу без
 * этих полей, клиент не упадёт — вычисляем fallback через buildFullId.
 */
function ensureFullId(
  task: TaskEntity,
  fallbackPrefix?: string,
  parentTaskNumber?: number | null,
): TaskEntity {
  if (!task || typeof task !== 'object' || !task.id) {
    if (process.env.NODE_ENV === 'development') {
      console.error('[DataContext] ensureFullId: task without id received:', {
        task,
        fallbackPrefix,
        keys: task && typeof task === 'object' ? Object.keys(task) : undefined,
        stack: new Error('ensureFullId guard').stack,
      });
    }
    return task;
  }
  if (task.full_id && task.workspace_prefix) return task;
  const prefix = task.workspace_prefix || fallbackPrefix || 'TASK';
  const fullId = resolveFullId({
    serverFullId: task.full_id,
    prefix,
    taskNumber: task.task_number,
    taskId: task.id,
    subtaskIndex: task.subtask_index,
    parentTaskNumber,
  });
  return { ...task, full_id: fullId, workspace_prefix: prefix };
}

/** Map raw API / DB task row → TaskEntity (единый путь для load + realtime). */
function toTaskEntity(
  raw: Record<string, unknown> & { id: string; task_number?: number | null; workspace_id?: string },
  prefix: string,
  parentTaskNumber?: number | null,
): TaskEntity {
  // SUB-01: `serverFullId` здесь НЕЛЬЗЯ игнорировать. Раньше toTaskEntity
  // пересчитывал full_id всегда, и путь первичной загрузки выбрасывал
  // правильное «ONIT-41-SUB-1» от сервера, подставляя «ONIT-SUB-1»: номера
  // родителя он не знал. Теперь доверяем серверу, а считаем только когда его
  // значения нет (Realtime-ряд без full_id).
  const fullId = resolveFullId({
    serverFullId: raw.full_id as string | undefined,
    prefix,
    taskNumber: raw.task_number as number | null | undefined,
    taskId: raw.id,
    subtaskIndex: raw.subtask_index as number | null | undefined,
    parentTaskNumber,
  });
  return {
    ...raw,
    full_id: fullId,
    workspace_prefix: prefix,
    ai_hint: (raw as any).ai_hint ?? null,
    hint_sources: Array.isArray((raw as any).hint_sources) ? (raw as any).hint_sources : [],
    story_points: (raw as any).story_points === undefined ? null : (raw as any).story_points,
  } as TaskEntity;
}

type TasksRow = Database['public']['Tables']['tasks']['Row'];
type Workspace = Database['public']['Tables']['workspaces']['Row'];
type Worker = Database['public']['Tables']['workers']['Row'];

export type FlowMetrics = FlowMetricsResponse;

interface DataStore {
  tasks: {
    items: TaskEntity[];
    lastUpdated: number | null;
  };
  metrics: {
    data: FlowMetrics | null;
    lastUpdated: number | null;
  };
  workspaces: {
    items: Workspace[];
    lastUpdated: number | null;
  };
  workers: {
    items: Worker[];
    lastUpdated: number | null;
  };
  /** UUID of the user's currently selected workspace/board */
  activeWorkspaceId: string | null;
  // boards удалён (BOARD-AGG): агрегаты «Стола» переехали в React Query
  // (useBoardCounts) — сервер считает counts/riskData/members/sprints.
  /** Whether the very first load from server has completed */
  _firstLoadDone: boolean;
}

type Action =
  | { type: 'SET_TASKS'; payload: TaskEntity[] }
  | { type: 'PATCH_TASK'; payload: TaskEntity }
  | { type: 'REMOVE_TASK'; payload: string }
  | { type: 'SET_METRICS'; payload: FlowMetrics | null }
  | { type: 'PATCH_METRICS'; payload: Partial<FlowMetrics> }
  | { type: 'SET_WORKSPACES'; payload: Workspace[] }
  | { type: 'REMOVE_WORKSPACE'; payload: string }
  | { type: 'SET_WORKERS'; payload: Worker[] }
  | { type: 'SET_ACTIVE_WORKSPACE'; payload: string | null }
  | { type: 'SET_FIRST_LOAD_DONE'; payload: true }
  | { type: 'APPLY_SNAPSHOT'; payload: { tasks: TaskEntity[]; metrics: FlowMetrics | null } }
  | { type: 'CLEAR_ALL'; payload: null };

const initialState: DataStore = {
  tasks: { items: [], lastUpdated: null },
  metrics: { data: null, lastUpdated: null },
  workspaces: { items: [], lastUpdated: null },
  workers: { items: [], lastUpdated: null },
  activeWorkspaceId: null,
  _firstLoadDone: false,
};

export function dataReducer(state: DataStore, action: Action): DataStore {
  switch (action.type) {
    case 'SET_TASKS': {
      const invalid = action.payload.filter((t) => !t || !t.id);
      if (invalid.length > 0 && process.env.NODE_ENV === 'development') {
        console.error('[DataContext] SET_TASKS: ignored tasks without id:', {
          count: invalid.length,
          sample: invalid.slice(0, 3),
          stack: new Error('SET_TASKS guard').stack,
        });
      }
      return {
        ...state,
        tasks: {
          items: action.payload.filter((t) => t && t.id).map((t) => ensureFullId(t)),
          lastUpdated: Date.now(),
        },
      };
    }
    case 'PATCH_TASK': {
      if (!action.payload || typeof action.payload !== 'object' || !action.payload.id) {
        if (process.env.NODE_ENV === 'development') {
          let serialized = 'N/A';
          try {
            serialized = JSON.stringify(action.payload);
          } catch (e) {
            serialized = `[unserializable: ${e instanceof Error ? e.message : String(e)}]`;
          }
          console.error('[DataContext] PATCH_TASK: ignored invalid payload:', {
            payload: action.payload,
            serialized,
            keys:
              action.payload && typeof action.payload === 'object'
                ? Object.keys(action.payload)
                : undefined,
            stack: new Error('PATCH_TASK guard').stack,
          });
        }
        return state;
      }
      const safeTask = ensureFullId(action.payload);
      const idx = state.tasks.items.findIndex((t) => t.id === safeTask.id);
      if (idx === -1) {
        return {
          ...state,
          tasks: {
            items: [...state.tasks.items, safeTask],
            lastUpdated: Date.now(),
          },
        };
      }
      const next = [...state.tasks.items];
      next[idx] = safeTask;
      return {
        ...state,
        tasks: { items: next, lastUpdated: Date.now() },
      };
    }
    case 'REMOVE_TASK':
      return {
        ...state,
        tasks: {
          items: state.tasks.items.filter((t) => t.id !== action.payload),
          lastUpdated: Date.now(),
        },
      };
    case 'SET_METRICS':
      return {
        ...state,
        metrics: { data: action.payload, lastUpdated: Date.now() },
      };
    case 'PATCH_METRICS': {
      const current = state.metrics.data;
      if (!current) return state;
      return {
        ...state,
        metrics: {
          data: { ...current, ...action.payload },
          lastUpdated: Date.now(),
        },
      };
    }
    case 'SET_WORKSPACES':
      return {
        ...state,
        workspaces: { items: action.payload, lastUpdated: Date.now() },
      };
    case 'REMOVE_WORKSPACE': {
      const wasActive = state.activeWorkspaceId === action.payload;
      return {
        ...state,
        workspaces: {
          items: state.workspaces.items.filter((w) => w.id !== action.payload),
          lastUpdated: Date.now(),
        },
        activeWorkspaceId: wasActive ? null : state.activeWorkspaceId,
        // Удалённая активная доска не должна оставлять свои задачи/метрики
        // на экране и в снимке.
        ...(wasActive
          ? {
              tasks: { items: [], lastUpdated: null },
              metrics: { data: null, lastUpdated: null },
            }
          : {}),
      };
    }
    case 'SET_WORKERS':
      return {
        ...state,
        workers: { items: action.payload, lastUpdated: Date.now() },
      };
    case 'SET_ACTIVE_WORKSPACE':
      return { ...state, activeWorkspaceId: action.payload };
    // SET_BOARDS удалён (BOARD-AGG): карточки досок теперь серверные агрегаты
    // через React Query (queryKey ['board-counts'], см. hooks/useBoardCounts).
    case 'SET_FIRST_LOAD_DONE':
      return { ...state, _firstLoadDone: true };
    // В3: снимок доски из хранилища. lastUpdated НЕ трогаем (Д-11 плана):
    // иначе TTL-логика refreshMetrics решит, что данные свежие, и пропустит
    // обновление из сети на 30 с.
    case 'APPLY_SNAPSHOT': {
      return {
        ...state,
        tasks: {
          items: action.payload.tasks.filter((t) => t && t.id).map((t) => ensureFullId(t)),
          lastUpdated: state.tasks.lastUpdated,
        },
        metrics: {
          data: action.payload.metrics,
          lastUpdated: state.metrics.lastUpdated,
        },
      };
    }
    case 'CLEAR_ALL':
      return { ...initialState, _firstLoadDone: state._firstLoadDone };
    default:
      return state;
  }
}

interface DataContextValue {
  state: DataStore;
  dispatch: React.Dispatch<Action>;
  loadBoardsData: (
    workspaceId?: string,
    options?: { partial?: boolean; force?: boolean },
  ) => Promise<void>;
  setActiveWorkspace: (workspaceId: string) => Promise<void>;
  authData: import('../../types/api').InitResponse | null;
  isLoadingAuth: boolean;
  firstLoadDone: boolean;
  dataError: string | null;
  isSwitchingWorkspace: boolean;
  /**
   * В3: снимок доски, который сейчас на экране.
   *
   * null — на экране данные из сети. Иначе: savedAt — когда снимок сохранён,
   * stale — сеть не смогла обновить доску (показываем снимок, помечая его).
   */
  snapshot: { savedAt: number; stale: boolean } | null;
  /** Явное состояние загрузки доски, см. lib/dataStatus.ts. */
  dataStatus: DataStatus;
  removeWorkspace: (workspaceId: string) => void;
}

const DataContext = createContext<DataContextValue | null>(null);

export function DataProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(dataReducer, initialState);
  const { data: authData, isLoading: isLoadingAuth, initData } = useTelegramAuth();

  // initData приходит из SDK Telegram отдельной веткой React и может
  // отставать от auth-ответа. Как и до 14.12 — берём ТЕКУЩЕЕ значение без
  // ожидания (гейт initDataGate удалён). Если его ещё нет, загрузка доски
  // повторится, когда initData появится: эффект авторизации ниже зависит от
  // initData. Без этого повтора доска осталась бы пустой навсегда.
  const initDataRef = useRef('');
  useEffect(() => {
    initDataRef.current = initData;
  }, [initData]);

  const loadGuardRef = useRef(createLatestLoadGuard());
  const activeWorkspaceSaveRef = useRef<Promise<void>>(Promise.resolve());
  const activeWorkspaceIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeWorkspaceIdRef.current = state.activeWorkspaceId;
  }, [state.activeWorkspaceId]);

  const [dataError, setDataError] = useState<string | null>(null);
  const [isSwitchingWorkspace, setIsSwitchingWorkspace] = useState(false);
  // В3: снимок доски на экране (null — на экране данные из сети).
  const [snapshot, setSnapshot] = useState<{ savedAt: number; stale: boolean } | null>(null);
  const snapshotRef = useRef<{ savedAt: number; stale: boolean } | null>(null);
  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);
  // Для какой доски в сторе сейчас данные: снимок этой доски повторно
  // применять нельзя (он заменил бы свежие данные сети старыми карточками).
  const storeWorkspaceRef = useRef<string | null>(null);
  // id профиля Telegram: снимок принадлежит конкретному пользователю.
  const profileIdRef = useRef('');
  useEffect(() => {
    profileIdRef.current = authData?.profile_id ?? '';
  }, [authData?.profile_id]);
  // Троттл записи снимка: сериализация карточек и запись в хранилище -
  // синхронная работа на главном потоке (десятки мс на 200+ карточках).
  // Фоновые обновления доски идут каждые 30 с, писать снимок чаще незачем:
  // снимок нужен только на следующее открытие, а TTL - 10 мин.
  const lastSnapshotWriteRef = useRef<{ workspaceId: string; at: number } | null>(null);
  const SNAPSHOT_WRITE_THROTTLE_MS = 30_000;
  // С какой минуты мы ждём initData (null = не ждём). Заполняется, когда
  // загрузка отложена из-за отсутствия initData.
  const [initDataWaitStartedAt, setInitDataWaitStartedAt] = useState<number | null>(null);

  const queryClient = useQueryClient();
  const lastCountsInvalidateRef = useRef(0);
  // BOARD-AGG: realtime-события задач → помечаем агрегаты «Стола» протухшими
  // (троттл 3s — invalidate дешёвый, но штормить refetch при bulk-insert не нужно).
  const invalidateCountsThrottled = useCallback(() => {
    const now = Date.now();
    if (now - lastCountsInvalidateRef.current < 3000) return;
    lastCountsInvalidateRef.current = now;
    void queryClient.invalidateQueries({ queryKey: BOARD_COUNTS_QUERY_KEY });
  }, [queryClient]);
  // Realtime-события tasks (в т.ч. review_action из Telegram/другой вкладки,
  // ops_terminal агента, checkpoint) → очередь и счётчики «Требует внимания»
  // протухают. Дебаунс 1s склеивает пачку изменений одной задачи/прогона.
  const attentionInvalidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const invalidateAttentionSoon = useCallback(() => {
    if (attentionInvalidateTimerRef.current !== null) return;
    attentionInvalidateTimerRef.current = setTimeout(() => {
      attentionInvalidateTimerRef.current = null;
      invalidateAttentionQueries(queryClient);
    }, 1000);
  }, [queryClient]);
  useEffect(() => () => {
    if (attentionInvalidateTimerRef.current !== null) {
      clearTimeout(attentionInvalidateTimerRef.current);
      attentionInvalidateTimerRef.current = null;
    }
  }, []);

  // BOARD-AGG: prefetch агрегатов «Стола» сразу после первого лоада — первый
  // переход на /boards рисуется мгновенно из кэша (блюр-заглушки не показываются).
  useEffect(() => {
    if (!state._firstLoadDone) return;
    const initData = initDataRef.current;
    if (!initData) return;
    void queryClient.prefetchQuery({
      queryKey: BOARD_COUNTS_QUERY_KEY,
      queryFn: () => fetchBoardCounts(initData),
    });
  }, [state._firstLoadDone, queryClient]);

  // Сетевой слой загрузки доски (lib/boardLoader.ts): прямой запрос my-data,
  // один повтор только при временном сбое. React Query и кэш ответов убраны
  // (откат к поведению до 14.12).
  const loader = useMemo(
    () => createBoardLoader({ getInitData: () => initDataRef.current }),
    [],
  );

  // Сколько загрузок сейчас в полёте — для dataStatus «refreshing».
  const [pendingLoads, setPendingLoads] = useState(0);

  /**
   * В3: применить снимок доски, если он есть и не просрочен.
   *
   * Снимок рисуется мгновенно, пока идёт сетевая загрузка, и заменяется её
   * ответом. Он НЕ меняет lastUpdated (Д-11) и не является источником правды.
   * Возвращает true, если снимок применён.
   */
  const applySnapshotIfFresh = useCallback((workspaceId: string): boolean => {
    // В сторе уже есть данные этой доски (сеть отдала их раньше) - снимок
    // применять нельзя: он заменил бы свежие карточки старыми.
    if (storeWorkspaceRef.current === workspaceId) return false;
    const snap = readBoardSnapshot(workspaceId, { userId: profileIdRef.current });
    if (!snap) return false;
    const tasks = (snap.tasks as TaskEntity[]).filter((t) => t && t.id);
    dispatch({
      type: 'APPLY_SNAPSHOT',
      payload: { tasks, metrics: (snap.metrics as FlowMetrics | null) ?? null },
    });
    setSnapshot({ savedAt: snap.savedAt, stale: false });
    return true;
  }, []);

  /** Применить ответ my-data к стору (маппинг ответа в сущности + dispatch). */
  const applyBoardPayload = useCallback(
    (payload: BoardPayload, workspaceId: string | undefined, isPartial: boolean) => {
      const {
        workers: workersData,
        allWorkspaceWorkers: allWorkersData,
        workspaces: wsData,
        tasks,
        metrics,
      } = payload;

      const tasksList = tasks ?? [];
      const wsById = new Map<string, string>(
        (wsData ?? []).map((w: any) => [w.id, w.task_prefix ?? 'TASK']),
      );

      // SUB-01: номера родителей собираем ДО маппинга. Без этого подзадача в
      // сторе получала «ONIT-SUB-1»: сервер присылал верный «ONIT-41-SUB-1»,
      // а клиент его перезаписывал своим расчётом без номера родителя.
      const parentNumberById = new Map<string, number | null>(
        tasksList
          .filter((t: any) => t && t.id)
          .map((t: any) => [t.id, (t.task_number ?? null) as number | null]),
      );

      const taskEntities: TaskEntity[] = tasksList
        .filter((task: any) => task && task.id)
        .map((task: any) => {
          const prefix = wsById.get(task.workspace_id) ?? 'TASK';
          return toTaskEntity(
            task,
            prefix,
            parentTaskNumberFor(task, parentNumberById),
          );
        });

      // Tenant isolation: full load может вернуть задачи всех workspace —
      // в state.tasks оставляем только активный (если workspaceId задан).
      const tasksForStore =
        isPartial || !workspaceId
          ? taskEntities
          : taskEntities.filter((t) => (t as any).workspace_id === workspaceId);

      if (isPartial) {
        dispatch({ type: 'SET_WORKERS', payload: allWorkersData ?? workersData ?? [] });
      } else {
        dispatch({ type: 'SET_WORKERS', payload: workersData ?? [] });
        dispatch({ type: 'SET_WORKSPACES', payload: wsData ?? [] });
      }

      dispatch({ type: 'SET_TASKS', payload: tasksForStore });

      if (metrics) {
        dispatch({ type: 'SET_METRICS', payload: metrics });
      }

      // BOARD-AGG: board cards / riskData больше не считаются здесь —
      // агрегаты «Стола» живут в React Query (useBoardCounts).

      dispatch({ type: 'SET_FIRST_LOAD_DONE', payload: true });

      // Возвращаем применённые данные: из них пишется снимок доски (В3).
      return { tasks: tasksForStore, metrics: metrics ?? null };
    },
    [],
  );

  const loadBoardsData = useCallback(
    async (workspaceId?: string, options?: { partial?: boolean; force?: boolean }) => {
      const isPartial = options?.partial ?? false;
      const force = options?.force ?? false;
      // Без initData запрос невозможен. Раньше мы всё равно пытались, получали
      // отказ и попутно снимали гейт первой загрузки - из-за чего доска
      // рисовалась пустой (моргание), а потом наполнялась. Теперь загрузка
      // откладывается: когда initData придёт, эффект авторизации (он
      // зависит от initData) запустит её сам.
      if (!shouldStartBoardLoad({ hasInitData: Boolean(initDataRef.current) })) {
        setInitDataWaitStartedAt((prev) => prev ?? Date.now());
        reportScreenState({
          build: BUILD_SHA,
          ...buildBoardLoadReport({ outcome: 'no-initdata', workspaceId: workspaceId ?? null }),
        });
        return;
      }
      setInitDataWaitStartedAt(null);
      // В0-инструментация: попытка загрузки доски. Поле «был ли initData»
      // различает первое открытие (initData уже есть) и повторное
      // (авторизация из кэша пришла раньше initData) — по нему проверяется
      // гипотеза о пустом кадре.
      noteBoardLoadAttempt(Boolean(initDataRef.current));
      // «Узкая» загрузка (partial + workspace) независима от остальных;
      // прочие подчиняются «последний вызов побеждает».
      const scoped = isPartial && Boolean(workspaceId);
      const generation = scoped ? 0 : loadGuardRef.current.begin();
      const canApply = () =>
        shouldApplyBoardResult({
          workspaceId,
          partial: isPartial,
          activeWorkspaceId: activeWorkspaceIdRef.current,
          isLatestUnscoped: scoped || loadGuardRef.current.isCurrent(generation),
        });

      setPendingLoads((n) => n + 1);
      try {
        const payload = await loader.load(workspaceId, { partial: isPartial, force });
        // Ответ по уже не активной доске или устаревший вызов к стору не
        // применяется — иначе он подменил бы данные текущей доски.
        if (!canApply()) {
          reportScreenState({
            build: BUILD_SHA,
            ...buildBoardLoadReport({
              outcome: 'dropped',
              workspaceId: workspaceId ?? null,
              activeWorkspaceId: activeWorkspaceIdRef.current,
              partial: isPartial,
              taskCount: payload.tasks?.length ?? null,
              snapshotOnScreen: !!snapshotRef.current,
            }),
          });
          return;
        }
        const applied = applyBoardPayload(payload, workspaceId, isPartial);
        // Снимок был на экране в момент прихода свежих данных? Если после
        // загрузки он остался - значит свежие данные до экрана не долетели.
        const snapshotWasOnScreen = !!snapshotRef.current;
        let snapshotWritten: boolean | null = null;
        setDataError(null);
        // В3: свежие данные пришли — снимок больше не нужен, а новый снимок
        // сохраняется для следующего открытия (мгновенная картинка).
        setSnapshot(null);
        const snapshotWorkspaceId = workspaceId ?? activeWorkspaceIdRef.current;
        if (snapshotWorkspaceId) {
          storeWorkspaceRef.current = snapshotWorkspaceId;
          // В снимок попадают только карточки активной доски: снимок одной
          // доски не должен показываться под именем другой.
          const snapshotTasks = (applied.tasks as (TaskEntity & { workspace_id?: string })[])
            .filter((t) => !t.workspace_id || t.workspace_id === snapshotWorkspaceId)
            // raw_input доска не рисует (только ИИ-создатель), а текст бывает
            // длинным - в снимок он не нужен и раздувает его вдвое.
            .map((t) => {
              const raw = (t as { raw_input?: unknown }).raw_input;
              if (typeof raw !== 'string' || raw.length === 0) return t;
              const { raw_input: _dropped, ...rest } = t as TaskEntity & { raw_input?: string };
              return rest;
            });
          const lastWrite = lastSnapshotWriteRef.current;
          const now = Date.now();
          if (
            !lastWrite ||
            lastWrite.workspaceId !== snapshotWorkspaceId ||
            now - lastWrite.at >= SNAPSHOT_WRITE_THROTTLE_MS
          ) {
            const written = writeBoardSnapshot(snapshotWorkspaceId, {
              tasks: snapshotTasks,
              metrics: applied.metrics,
            }, { userId: profileIdRef.current });
            noteSnapshotWrite(written);
            snapshotWritten = written;
            if (written) {
              lastSnapshotWriteRef.current = { workspaceId: snapshotWorkspaceId, at: now };
            } else {
              // Не записали - троттл не двигаем, чтобы следующая загрузка
              // попробовала снова (квота или размер снимка).
              console.warn('[DataContext] снимок доски не записан (квота или размер)');
            }
          }
        }
        reportScreenState({
          build: BUILD_SHA,
          ...buildBoardLoadReport({
            outcome: 'applied',
            workspaceId: workspaceId ?? null,
            activeWorkspaceId: activeWorkspaceIdRef.current,
            partial: isPartial,
            taskCount: payload.tasks?.length ?? null,
            snapshotOnScreen: snapshotWasOnScreen,
            snapshotWritten,
          }),
        });
      } catch (err) {
        if (err instanceof NoInitDataError) {
          // initData исчез между проверкой и запросом - откладываем загрузку.
          // Гейт первой загрузки НЕ снимаем: пустая доска - это и есть тот
          // баг, который мы убираем (волна В1).
          console.warn('[DataContext] loadBoardsData: initData не появился — ждём и повторим');
          setInitDataWaitStartedAt((prev) => prev ?? Date.now());
          reportScreenState({
            build: BUILD_SHA,
            ...buildBoardLoadReport({ outcome: 'no-initdata', workspaceId: workspaceId ?? null }),
          });
          return;
        }
        // Сбой запроса по доске, которая уже не активна, интерфейс не касается.
        if (!canApply()) return;

        const isAbort =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError');
        const message = isAbort
          ? 'timeout_loading_boards_data'
          : err instanceof Error
            ? err.message
            : 'failed_to_load_boards_data';
        console.error('[DataContext] failed to load boards data:', err);
        reportScreenState({
          build: BUILD_SHA,
          ...buildBoardLoadReport({
            outcome: 'error',
            workspaceId: workspaceId ?? null,
            activeWorkspaceId: activeWorkspaceIdRef.current,
            partial: isPartial,
            snapshotOnScreen: !!snapshotRef.current,
            error: message,
          }),
        });
        // В3: если на экране снимок доски - НЕ заменяем его экраном ошибки:
        // человек должен видеть доску (пусть и старую) и понимать, что она
        // не обновилась (П-1 плана).
        if (snapshotRef.current) {
          setSnapshot((prev) => (prev ? { ...prev, stale: true } : prev));
          dispatch({ type: 'SET_FIRST_LOAD_DONE', payload: true });
          return;
        }
        // Стор при сбое НЕ трогаем: прежние данные остаются на экране
        // (если стор уже пуст — страница покажет ошибку с повтором).
        setDataError(message);
        // Release the first-load gate even on failure, so dataError screens
        // with a retry button become reachable instead of an infinite loader.
        dispatch({ type: 'SET_FIRST_LOAD_DONE', payload: true });
      } finally {
        setPendingLoads((n) => n - 1);
      }
    },
    [loader, applyBoardPayload],
  );

  const workspacesKey =
    authData?.workspaces?.map((w: any) => w.id).join(',') ?? '';

  useEffect(() => {
    if (!authData?.worker) return;

    const worker: Worker = {
      id: authData.worker.id,
      workspace_id: authData.worker.workspace_id,
      source_id: '',
      type: 'human',
      role: authData.worker.role,
      role_title: null,
      display_name: authData.worker.display_name,
      is_active: true,
      created_at: new Date().toISOString(),
    };
    dispatch({ type: 'SET_WORKERS', payload: [worker] });

    if (authData.workspaces.length > 0) {
      const now = new Date().toISOString();
      const workspaces: Workspace[] = authData.workspaces.map((ws: any) => ({
        id: ws.id,
        name: ws.name,
        slug: ws.slug,
        task_prefix: ws.task_prefix,
        owner_id: '',
        plan: 'free',
        story_points_enabled: false,
        cognitive_budget_enabled: false,
        telegram_chat_id: null,
        linked_at: null,
        created_at: now,
        updated_at: now,
      }));
      dispatch({ type: 'SET_WORKSPACES', payload: workspaces });
    } else {
      // Пользователь остался без досок (новый аккаунт или потерял последнюю
      // доску) — очищаем список, иначе меню и экраны продолжат видеть старые.
      dispatch({ type: 'SET_WORKSPACES', payload: [] });
    }

    const activeWsId = authData.launch_context?.workspace_id ?? authData.last_active_workspace_id ?? null;
    const targetWorkspaceId = activeWsId || authData.worker.workspace_id;

    if (targetWorkspaceId) {
      // Реф обновляем синхронно: ответ загрузки сверяется с активной доской
      // через него, а эффект синхронизации с state отработает только после рендера.
      activeWorkspaceIdRef.current = targetWorkspaceId;
      dispatch({ type: 'SET_ACTIVE_WORKSPACE', payload: targetWorkspaceId });
      // В3: снимок доски рисуется сразу, сеть обновит его следом.
      applySnapshotIfFresh(targetWorkspaceId);
      storeWorkspaceRef.current = targetWorkspaceId;
      void loadBoardsData(targetWorkspaceId, { partial: true });
    } else {
      // Brand-new user without any workspace (is_new_user=true): there is no
      // server data to load. Release the first-load gate so AuthLoader hides
      // the GlobalLoader and the onboarding flow (/board/create) can render.
      // Previously this branch was a no-op and firstLoadDone stayed false
      // forever — infinite loading for every new user (fixes onboarding bug).
      dispatch({ type: 'SET_FIRST_LOAD_DONE', payload: true });
    }
    // initData в зависимостях: без него загрузка доски, отказавшаяся из-за
    // отсутствия initData, никогда не повторилась бы (доска пустая).
  }, [authData?.worker?.id, authData?.launch_context?.workspace_id, workspacesKey, initData, loadBoardsData, applySnapshotIfFresh]);

  // Ждём initData: если он не пришёл за 12 с - показываем ошибку с кнопкой
  // «Повторить», а не пустую доску и не вечный лоадер. Таймаут относится
  // ТОЛЬКО к ожиданию initData: начатая загрузка живёт свои 30 с
  // (BOARDS_DATA_TIMEOUT_MS), обрывать её нельзя.
  React.useEffect(() => {
    if (initDataWaitStartedAt === null) return;
    if (initData) return;
    const waitingMs = Date.now() - initDataWaitStartedAt;
    if (initDataWaitExpired({ waitingMs })) {
      console.error('[DataContext] initData не пришёл — показываем ошибку загрузки доски');
      setDataError('init_data_timeout');
      dispatch({ type: 'SET_FIRST_LOAD_DONE', payload: true });
      return;
    }
    const timer = setTimeout(() => {
      setDataError('init_data_timeout');
      dispatch({ type: 'SET_FIRST_LOAD_DONE', payload: true });
    }, INIT_DATA_WAIT_TIMEOUT_MS - waitingMs);
    return () => clearTimeout(timer);
    // state._firstLoadDone и dataError в зависимостях: любое их изменение
    // должно отменять таймаут (загрузка успела или ошибка уже показана).
  }, [initDataWaitStartedAt, initData, state._firstLoadDone, dataError]);

  /**
   * Дождаться initData (Ш4б).
   *
   * Раньше setActiveWorkspace выходил, если initData ещё не пришёл, а
   * вызывающий код успевал стереть ?workspace_id= из адреса - переход по
   * deep-link терялся. Теперь ждём initData до таймаута ожидания.
   */
  const waitForInitData = useCallback(async (): Promise<string> => {
    if (initDataRef.current) return initDataRef.current;
    const deadline = Date.now() + INIT_DATA_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (initDataRef.current) return initDataRef.current;
    }
    return '';
  }, []);

  const setActiveWorkspace = useCallback(
    async (workspaceId: string) => {
      const currentInitData = await waitForInitData();
      if (!currentInitData) {
        console.warn('[DataContext] setActiveWorkspace: initData не пришёл — грузить доску нечем');
        return;
      }

      // Повторный выбор УЖЕ активной доски (BoardCard вызывает onSelect при
      // каждом тапе, в том числе перед переходом на выбранную доску) не должен
      // стирать задачи и метрики: оборванная загрузка оставила бы доску пустой.
      // Данные просто тихо обновляются поверх имеющихся.
      if (activeWorkspaceIdRef.current === workspaceId) {
        await loadBoardsData(workspaceId, { partial: true });
        return;
      }

      activeWorkspaceIdRef.current = workspaceId;
      dispatch({ type: 'SET_ACTIVE_WORKSPACE', payload: workspaceId });

      // Как и до 14.12: кэша ответов нет — стор очищается, показывается
      // оверлей смены доски, данные приходят новым запросом.
      //
      // В3 (Ш4): если для целевой доски есть снимок - показываем его сразу,
      // пустого кадра не возникает. Снимок ДРУГОЙ доски под именем новой
      // показывать нельзя (Д-9), поэтому без снимка стор очищается, как раньше.
      const switchedToSnapshot = applySnapshotIfFresh(workspaceId);
      if (!switchedToSnapshot) {
        // Снимок ПРЕЖНЕЙ доски больше не на экране: состояние снимка сбрасываем
        // синхронно (ref + state). Иначе бейдж «Обновляется» остался бы над
        // новой доской, а обработчик сбоя увидел бы чужой снимок и ПОДАВИЛ
        // экран ошибки (пустая доска без кнопки «Повторить»).
        snapshotRef.current = null;
        setSnapshot(null);
        dispatch({ type: 'SET_METRICS', payload: null });
        dispatch({ type: 'SET_TASKS', payload: [] });
      }
      storeWorkspaceRef.current = workspaceId;
      setIsSwitchingWorkspace(true);

      activeWorkspaceSaveRef.current = activeWorkspaceSaveRef.current.then(async () => {
        try {
          const saveResponse = await fetch('/api/workspaces/active-workspace', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ init_data: currentInitData, workspace_id: workspaceId }),
          });
          if (!saveResponse.ok) {
            console.error('[DataContext] Failed to save active workspace:', saveResponse.status);
          }
        } catch (err) {
          console.error('[DataContext] Failed to save active workspace:', err);
        }
      });
      void activeWorkspaceSaveRef.current;

      try {
        await loadBoardsData(workspaceId, { partial: true });
      } finally {
        setIsSwitchingWorkspace(false);
      }
    },
    [loadBoardsData, loader, applyBoardPayload, waitForInitData, applySnapshotIfFresh],
  );

  const tasksRef = useRef(state.tasks.items);
  useEffect(() => {
    tasksRef.current = state.tasks.items;
  }, [state.tasks.items]);

  const workspacesRef = useRef(state.workspaces.items);
  useEffect(() => {
    workspacesRef.current = state.workspaces.items;
  }, [state.workspaces.items]);

  useEffect(() => {
    const workspaceId = state.activeWorkspaceId;
    if (!workspaceId) return;

    const getPrefix = (wsId: string) => {
      const ws = workspacesRef.current.find((w) => w.id === wsId);
      return ws?.task_prefix ?? 'TASK';
    };
    const prefix = getPrefix(workspaceId);
    const supabase = getClient();

    const handleRealtime = (payload: {
      eventType: string;
      new: TasksRow | null;
      old: TasksRow | null;
    }) => {
      if (activeWorkspaceIdRef.current !== workspaceId) {
        return;
      }

      if (process.env.NODE_ENV === 'development') {
        try {
          console.debug('[DataContext] realtime event:', {
            eventType: payload.eventType,
            newKeys:
              payload.new && typeof payload.new === 'object'
                ? Object.keys(payload.new)
                : undefined,
            newSerialized: payload.new
              ? JSON.stringify(payload.new).slice(0, 500)
              : null,
          });
        } catch {
          /* ignore */
        }
      }

      if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
        const raw = payload.new as TasksRow | null;
        if (!raw || typeof raw !== 'object' || !raw.id) {
          if (process.env.NODE_ENV === 'development') {
            console.warn('[DataContext] realtime: skipped malformed task payload:', {
              eventType: payload.eventType,
              raw,
              rawKeys: raw && typeof raw === 'object' ? Object.keys(raw) : undefined,
            });
          }
          return;
        }
        if (raw.workspace_id && raw.workspace_id !== workspaceId) {
          return;
        }
        const previousTask = tasksRef.current.find((task) => task.id === raw.id);
        // SUB-01: подзадаче нужен номер РОДИТЕЛЯ, иначе Realtime собрал бы
        // display-id как «ONIT-SUB-1» и перезаписал бы правильный «ONIT-41-SUB-1»,
        // пришедший из API. Родитель уже в сторе — запрос не нужен.
        const taskEntity = toTaskEntity(
          { ...(raw as any), story_points: (raw as any).story_points ?? previousTask?.story_points },
          prefix,
          parentTaskNumberFor(raw, tasksRef.current),
        );
        dispatch({ type: 'PATCH_TASK', payload: taskEntity });
        invalidateCountsThrottled();
        invalidateAttentionSoon();
      } else if (payload.eventType === 'DELETE') {
        const oldTask = payload.old as TasksRow | null;
        if (!oldTask?.id) return;
        if (oldTask.workspace_id && oldTask.workspace_id !== workspaceId) {
          return;
        }
        dispatch({ type: 'REMOVE_TASK', payload: oldTask.id });
        invalidateCountsThrottled();
        invalidateAttentionSoon();
      }
    };

    const channel = supabase
      .channel(`global-tasks-${workspaceId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'tasks',
          filter: `workspace_id=eq.${workspaceId}`,
        },
        handleRealtime,
      )
      .subscribe();

    return () => {
      try {
        supabase.removeChannel(channel);
      } catch (err) {
        console.warn('[DataContext] Failed to remove realtime channel:', err);
      }
    };
  }, [state.activeWorkspaceId, invalidateCountsThrottled, invalidateAttentionSoon]);

  return (
    <DataContext.Provider
      value={{
        state,
        dispatch,
        loadBoardsData,
        setActiveWorkspace,
        authData,
        isLoadingAuth,
        firstLoadDone: state._firstLoadDone,
        dataError,
        isSwitchingWorkspace,
        snapshot,
        dataStatus: deriveDataStatus({
          firstLoadDone: state._firstLoadDone,
          isSwitchingWorkspace,
          hasMetrics: !!state.metrics.data,
          hasTasks: state.tasks.items.length > 0,
          dataError,
          pendingLoads,
        }),
        removeWorkspace: (workspaceId: string) => {
          if (activeWorkspaceIdRef.current === workspaceId) {
            activeWorkspaceIdRef.current = null;
            setSnapshot(null);
          }
          dispatch({ type: 'REMOVE_WORKSPACE', payload: workspaceId });
        },
      }}
    >
      {children}
    </DataContext.Provider>
  );
}

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) {
    throw new Error('useData must be used within DataProvider');
  }
  return ctx;
}
