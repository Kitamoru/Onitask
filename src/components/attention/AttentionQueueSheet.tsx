'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { ChevronDown, Loader2 } from 'lucide-react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button, NotchedPanel, TextArea } from '@/components/ui/desk-ui';
import { getAttentionQueue, runAttentionAction } from '@/lib/api/attention';
import { invalidateAttentionQueries } from '@/lib/api/attentionQuery';
import {
  checkpointDecision,
  getCheckpointDetails,
  getHandoffTargets,
  handoffEscalation,
  retryEscalation,
} from '@/lib/api/escalations';
import { reviewTask } from '@/lib/api/flow';
import {
  ATTENTION_ACTION_LABEL,
  ATTENTION_KIND_LABEL,
  ATTENTION_KIND_TONE,
  ATTENTION_TAG_STYLE,
  attentionEscalationTarget,
  attentionItemActions,
  attentionItemTitle,
  attentionRowText,
  formatAttentionAge,
} from '@/lib/attention';
import type { CheckpointDecisionAction } from '@/types/escalations';
import type {
  AttentionCounters,
  AttentionFilter,
  AttentionItem,
  AttentionPage,
  AttentionUiAction,
} from '@/types/attention';

const MAX_ANSWER_LENGTH = 2000;
const PAGE_SIZE = 20;

type SubSheetKind = 'retry' | 'answer' | 'handoff' | 'reassign' | 'review' | 'checkpoint';
type SubSheet = { kind: SubSheetKind; item: AttentionItem } | null;

export interface AttentionQueueSheetProps {
  open: boolean;
  onClose: () => void;
  scope: 'workspace' | 'all';
  /** Обязателен при scope='workspace'. */
  workspaceId?: string;
  /** Открыть задачу пункта (шторка закрывается сама). */
  onOpenTask: (item: AttentionItem) => void;
  /** Действие изменило задачу — вызывающий обновляет свои списки. */
  onTaskChanged?: (item: AttentionItem) => void;
}

/**
 * Шторка очереди «Требует внимания» — одна на оба экрана (ADR RISK-00).
 * Источник — POST /api/attention/queue; счётчики и порядок считает сервер.
 *
 * Разметка — 1:1 с прототипом docs/design/onitask-widget-dark-v11.html:
 *   · заголовок с акцентной линией;
 *   · вкладки-фильтры со счётчиками («Все», «Агенты», «Люди», «Отложенные»);
 *   · строка-аккордеон: номер задачи и возраст, тест-тег вида, название,
 *     а по раскрытию — детали, подсказка, действия и «Отложить до завтра»;
 *   · подгрузка длинной очереди кнопкой «Показать ещё N» и автоматически.
 *
 * F-5: Префетчинг — очередь загружается при монтировании компонента (enabled
 * не зависит от `open`), поэтому к моменту открытия шторки данные уже в кэше
 * React Query и шторка не пролагивает.
 */
export function AttentionQueueSheet({
  open,
  onClose,
  scope,
  workspaceId,
  onOpenTask,
  onTaskChanged,
}: AttentionQueueSheetProps) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<AttentionFilter>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const [subSheet, setSubSheet] = useState<SubSheet>(null);
  const [answerText, setAnswerText] = useState('');
  const [reasonText, setReasonText] = useState('');
  const [checkpointComment, setCheckpointComment] = useState('');
  const [showReason, setShowReason] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; action?: { label: string; run: () => void } } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Префетчинг: enabled не зависит от `open` — данные грузятся при монтировании.
  const enabled = scope === 'all' || Boolean(workspaceId);
  const queryKey = useMemo(
    () => ['attention-queue', scope, workspaceId ?? 'all', filter] as const,
    [scope, workspaceId, filter],
  );

  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      getAttentionQueue({
        scope,
        workspaceId,
        filter,
        cursor: pageParam,
        limit: PAGE_SIZE,
      }),
    getNextPageParam: (lastPage) => lastPage.next_cursor,
    enabled,
    staleTime: 15_000,
  });

  const items = useMemo(
    () => (query.data?.pages ?? []).flatMap((page) => page.items),
    [query.data],
  );
  const total = query.data?.pages[0]?.total ?? 0;
  const counters = query.data?.pages[0]?.counters;

  const invalidate = () => {
    // Шторка, счётчик виджета и любые другие scope очереди — один общий
    // инвалидатор, чтобы не оставить протухшую копию в соседнем кэше.
    invalidateAttentionQueries(queryClient);
  };

  /**
   * Оптимистичное исчезновение пункта: строка уходит из списка сразу, не дожидаясь
   * перезагрузки очереди, а счётчики уменьшаются — иначе виджет дёргал бы число
   * после ответа сервера.
   */
  const removeItemOptimistically = (item: AttentionItem) => {
    const bump = (counters: AttentionCounters): AttentionCounters => ({
      ...counters,
      all: Math.max(0, counters.all - 1),
      agents: Math.max(0, counters.agents - (item.waiting_for === 'agent' ? 1 : 0)),
      humans: Math.max(0, counters.humans - (item.waiting_for === 'human' ? 1 : 0)),
      byKind: {
        ...counters.byKind,
        [item.kind]: Math.max(0, (counters.byKind[item.kind] ?? 0) - 1),
      },
    });
    queryClient.setQueriesData<InfiniteData<AttentionPage>>(
      { queryKey: ['attention-queue', scope, workspaceId ?? 'all'] },
      (old) =>
        old
          ? {
              ...old,
              pages: old.pages.map((page) => ({
                ...page,
                items: page.items.filter((row) => row.id !== item.id),
                counters: bump(page.counters),
              })),
            }
          : old,
    );
    queryClient.setQueriesData<AttentionPage>(
      { queryKey: ['attention-counters', scope, workspaceId ?? 'all'] },
      (old) => (old ? { ...old, counters: bump(old.counters) } : old),
    );
  };

  const showToast = (text: string, action?: { label: string; run: () => void }) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ text, action });
    toastTimer.current = setTimeout(() => setToast(null), action ? 6000 : 4000);
  };

  const closeSub = () => {
    setSubSheet(null);
    setAnswerText('');
    setReasonText('');
    setCheckpointComment('');
    setShowReason(false);
    setActionError(null);
  };

  const finish = (item: AttentionItem | undefined, message?: string) => {
    closeSub();
    invalidate();
    if (item) onTaskChanged?.(item);
    if (message) showToast(message);
  };

  const retryMutation = useMutation({
    mutationFn: ({ taskId }: { taskId: string; displayId: string }) => retryEscalation(taskId),
    onSuccess: (_result, variables) =>
      finish(undefined, `Агент начал новый проход · ${variables.displayId}`),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось запустить задачу повторно',
      ),
  });

  const answerMutation = useMutation({
    mutationFn: ({ taskId, answer }: { taskId: string; displayId: string; answer: string }) =>
      retryEscalation(taskId, answer),
    onSuccess: (_result, variables) =>
      finish(undefined, `Ответ отправлен агенту · ${variables.displayId}`),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось отправить ответ',
      ),
  });

  const handoffMutation = useMutation({
    mutationFn: ({
      taskId,
      targetWorkerId,
    }: { taskId: string; targetWorkerId: string; targetName: string }) =>
      handoffEscalation(taskId, targetWorkerId),
    onSuccess: (_result, variables) =>
      finish(undefined, `Передано: ${variables.targetName} · ${variables.taskId}`),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось передать задачу',
      ),
  });

  const actionMutation = useMutation({
    mutationFn: (params: {
      item: AttentionItem;
      action: 'return_to_work' | 'reassign' | 'snooze' | 'unsnooze' | 'release_task' | 'resume';
      targetWorkerId?: string;
      targetName?: string;
    }) =>
      runAttentionAction({
        workspaceId: params.item.workspace_id,
        kind: params.item.kind,
        refId: params.item.ref_id,
        action: params.action,
        targetWorkerId: params.targetWorkerId,
      }),
    onSuccess: (result, variables) => {
      const id = variables.item.full_id ?? variables.item.id;
      if (variables.action === 'snooze') {
        // Пункт исчезает сразу и возвращается завтра утром — отдельной вкладки
        // «Отложенные» в очереди нет.
        removeItemOptimistically(variables.item);
        finish(variables.item);
        showToast(`Отложено до завтра · ${id}`, {
          label: 'Отменить',
          run: () => {
            actionMutation.mutate({
              item: variables.item,
              action: 'unsnooze',
            });
          },
        });
        return;
      }
      if (variables.action === 'unsnooze') {
        finish(variables.item, `Возвращено в очередь · ${id}`);
        return;
      }
      if (variables.action === 'return_to_work') {
        finish(variables.item, `Задача снова в работе · ${id}`);
        return;
      }
      if (variables.action === 'resume') {
        removeItemOptimistically(variables.item);
        const agent = result?.target_agent_name ? ` · ${result.target_agent_name}` : '';
        finish(variables.item, `Задача продолжена${agent} · ${id}`);
        return;
      }
      if (variables.action === 'release_task') {
        removeItemOptimistically(variables.item);
        finish(
          variables.item,
          variables.item.kind === 'stopped'
            ? `Задача снята · ${id}`
            : `Задача снята с агента · ${id}`,
        );
        return;
      }
      if (variables.action === 'reassign') {
        finish(
          variables.item,
          `Задачи переданы: ${variables.targetName ?? '—'} · ${id}`,
        );
        return;
      }
      finish(variables.item);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : 'Не удалось выполнить действие';
      setActionError(message);
      showToast(message);
    },
  });

  const checkpointMutation = useMutation({
    mutationFn: (params: {
      taskId: string;
      action: CheckpointDecisionAction;
      comment?: string;
    }) => checkpointDecision(params.taskId, params.action, params.comment),
    onSuccess: (_result, variables) => {
      const id = subSheet?.item.full_id ?? subSheet?.item.id ?? variables.taskId;
      const labels: Record<CheckpointDecisionAction, string> = {
        continue: `Агент продолжает · ${id}`,
        accept: `Принято, задача на проверке · ${id}`,
        return: `Возвращено с комментарием · ${id}`,
        stop: `Остановлено, артефакты сохранены · ${id}`,
      };
      finish(subSheet?.item, labels[variables.action]);
    },
    onError: (error) =>
      setActionError(
        error instanceof Error
          ? error.message
          : 'Не удалось выполнить действие контрольной точки',
      ),
  });

  const reviewMutation = useMutation({
    mutationFn: (params: {
      taskId: string;
      action: 'approve' | 'fix';
      reason?: string;
    }) => reviewTask(params.taskId, { action: params.action, reason: params.reason }),
    onSuccess: (result, variables) => {
      if ('error' in result && result.error) {
        setActionError(result.error);
        return;
      }
      const id = subSheet?.item.full_id ?? subSheet?.item.id ?? variables.taskId;
      finish(
        subSheet?.item,
        variables.action === 'approve'
          ? `Согласовано · ${id}`
          : `Возвращено на доработку · ${id}`,
      );
    },
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось принять решение',
      ),
  });

  const isPending =
    retryMutation.isPending ||
    answerMutation.isPending ||
    handoffMutation.isPending ||
    actionMutation.isPending ||
    reviewMutation.isPending ||
    checkpointMutation.isPending;

  const checkpointTaskId =
    subSheet?.kind === 'checkpoint' ? subSheet.item.task_id : null;
  const checkpointQuery = useQuery({
    queryKey: ['checkpoint-details', checkpointTaskId],
    queryFn: () => getCheckpointDetails(checkpointTaskId!),
    enabled: Boolean(checkpointTaskId),
    staleTime: 0,
  });

  const targetsQuery = useQuery({
    queryKey: ['attention-targets', subSheet?.item.workspace_id ?? null],
    queryFn: () => getHandoffTargets(subSheet!.item.workspace_id),
    enabled:
      Boolean(subSheet) &&
      (subSheet!.kind === 'handoff' || subSheet!.kind === 'reassign'),
    staleTime: 30_000,
  });

  // ADR RISK-00: возврат из действия — через Telegram.WebApp.BackButton.
  // keydown Escape внутри BottomSheet работает только в браузерном превью.
  useEffect(() => {
    const back = (
      window as unknown as {
        Telegram?: {
          WebApp?: {
            BackButton?: {
              show: () => void;
              hide: () => void;
              onClick: (cb: () => void) => void;
              offClick: (cb: () => void) => void;
            };
          };
        };
      }
    )?.Telegram?.WebApp?.BackButton;
    if (!back) return;
    if (!subSheet) {
      back.hide();
      return;
    }
    const handler = () => setSubSheet(null);
    back.show();
    back.onClick(handler);
    return () => {
      back.offClick(handler);
      back.hide();
    };
  }, [subSheet]);

  const openSub = (kind: SubSheetKind, item: AttentionItem) => {
    setActionError(null);
    setAnswerText('');
    setReasonText('');
    setCheckpointComment('');
    setShowReason(false);
    setSubSheet({ kind, item });
  };

  const handleAction = (action: AttentionUiAction, item: AttentionItem) => {
    if (action === 'open') {
      onClose();
      onOpenTask(item);
      return;
    }
    if (action === 'checkpoint') {
      openSub('checkpoint', item);
      return;
    }
    if (action === 'return_to_work') {
      setActionError(null);
      actionMutation.mutate({ item, action: 'return_to_work' });
      return;
    }
    if (action === 'snooze') {
      setActionError(null);
      actionMutation.mutate({ item, action: 'snooze' });
      return;
    }
    if (action === 'unsnooze') {
      setActionError(null);
      actionMutation.mutate({ item, action: 'unsnooze' });
      return;
    }
    if (action === 'resume') {
      if (item.kind === 'stopped' && item.resume_available === false) {
        showToast('Нет доступных агентов для продолжения');
        return;
      }
      setActionError(null);
      actionMutation.mutate({ item, action: 'resume' });
      return;
    }
    if (action === 'release_task') {
      setActionError(null);
      actionMutation.mutate({ item, action: 'release_task' });
      return;
    }
    openSub(action, item);
  };

  const submitCheckpoint = (action: CheckpointDecisionAction) => {
    if (!subSheet || subSheet.kind !== 'checkpoint' || !subSheet.item.task_id || isPending) return;
    const comment = checkpointComment.trim();
    if (action === 'return' && comment.length === 0) return;
    checkpointMutation.mutate({
      taskId: subSheet.item.task_id,
      action,
      comment: comment || undefined,
    });
  };

  const submitSub = (target?: { id: string; name: string }) => {
    if (!subSheet || isPending) return;
    const { item, kind } = subSheet;
    const escalationTarget = attentionEscalationTarget(item);
    if (kind === 'retry' && escalationTarget) {
      retryMutation.mutate(escalationTarget);
      return;
    }
    if (kind === 'answer' && escalationTarget) {
      const answer = answerText.trim();
      if (answer.length === 0) return;
      answerMutation.mutate({ ...escalationTarget, answer });
      return;
    }
    if (kind === 'handoff' && item.task_id && target) {
      handoffMutation.mutate({
        taskId: item.task_id,
        targetWorkerId: target.id,
        targetName: target.name,
      });
      return;
    }
    if (kind === 'reassign' && target) {
      actionMutation.mutate({
        item,
        action: 'reassign',
        targetWorkerId: target.id,
        targetName: target.name,
      });
      return;
    }
    if (kind === 'review' && item.task_id) {
      reviewMutation.mutate({
        taskId: item.task_id,
        action: showReason ? 'fix' : 'approve',
        reason: showReason ? reasonText.trim() : undefined,
      });
    }
  };

  const targets = (targetsQuery.data ?? []).filter((target) =>
    subSheet?.kind === 'reassign'
      ? target.id !== subSheet.item.ref_id
      : true,
  );

  // Отложенные пункты отдельной вкладкой не показываем: после «Отложить до
  // завтра» пункт исчезает из очереди и возвращается завтра утром.
  const tabs: Array<{ value: AttentionFilter; label: string; count: number }> = [
    { value: 'all', label: 'Все', count: counters?.all ?? 0 },
    { value: 'agents', label: 'Агенты', count: counters?.agents ?? 0 },
    { value: 'humans', label: 'Люди', count: counters?.humans ?? 0 },
  ];

  return (
    <>
      <BottomSheet open={open} onClose={onClose}>
        <div
          className="flex flex-col px-4 pb-6"
          style={{ height: 'min(62dvh, 460px)' }}
        >
          <div className="flex flex-none flex-col gap-4">
          {/* Заголовок шторки (прототип .sec) */}
          <div className="flex items-center gap-2.5">
            <span
              className="h-[18px] w-0.5 rounded-full bg-accent-amber"
              aria-hidden="true"
            />
            <h2 className="text-[17px] font-medium text-text">Требует внимания</h2>
          </div>

          {/* Вкладки-фильтры со счётчиками (прототип .seg) */}
          <div
            role="group"
            aria-label="Фильтр очереди"
            className="flex w-full gap-0 rounded-[4px] border p-[2px]"
            style={{
              backgroundColor: '#101010',
              borderColor: 'rgba(255, 255, 255, 0.2)',
              borderWidth: 1,
            }}
          >
            {tabs.map((tab) => {
              const isActive = filter === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => {
                    setFilter(tab.value);
                    setOpenId(null);
                  }}
                  className="flex min-h-9 flex-1 items-center justify-center rounded-[2px] px-1 text-xs font-medium leading-[18px]"
                  style={{
                    backgroundColor: isActive ? '#202020' : 'transparent',
                    color: isActive ? '#FAFAFA' : '#8B8B8B',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {tab.label} {tab.count}
                </button>
              );
            })}
          </div>
          </div>

          <div
            ref={listRef}
            className="mt-4 flex flex-1 flex-col gap-4 overflow-y-auto overscroll-contain"
          >
          {query.isLoading && (
            <div
              className="flex items-center justify-center gap-2 py-10 text-sm text-text-muted"
              role="status"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              Загружаем очередь
            </div>
          )}
          {query.isError && (
            <div
              className="flex flex-col items-center gap-3 py-8 text-center"
              role="alert"
            >
              <p className="text-sm text-text-muted">
                Не удалось загрузить очередь
              </p>
              <Button variant="outline" onClick={() => void query.refetch()}>
                Попробовать ещё раз
              </Button>
            </div>
          )}

          {/* Пустое состояние (прототип .empty) */}
          {query.isSuccess && items.length === 0 && (
            <NotchedPanel corner="panel" notch={8} borderWidth={1} border="var(--color-line)" fill="var(--color-surface)">
              <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
                <p className="text-sm font-medium text-text">
                  Нет задач, ожидающих решения
                </p>
                <p className="text-xs leading-4 text-text-muted">
                  Все задачи продолжают выполняться
                </p>
                <Button variant="outline" className="mt-4 h-10" onClick={onClose}>
                  Закрыть
                </Button>
              </div>
            </NotchedPanel>
          )}

          {/* Строки очереди */}
          {items.map((item) => (
            <AttentionRow
              key={item.id}
              item={item}
              expanded={openId === item.id}
              onToggle={() => setOpenId(openId === item.id ? null : item.id)}
              onAction={(action) => handleAction(action, item)}
              disabled={isPending}
            />
          ))}

          {/* Длинная очередь: «Показать ещё N» + автоподгрузка у нижнего края */}
          {query.hasNextPage && (
            <MoreButton
              rootRef={listRef}
              remaining={Math.max(total - items.length, 0)}
              loading={query.isFetchingNextPage}
              onLoad={() => void query.fetchNextPage()}
            />
          )}
          </div>
        </div>
      </BottomSheet>

      {/* Подтверждение повтора */}
      <BottomSheet open={subSheet?.kind === 'retry'} onClose={closeSub} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <BackToQueue onClick={closeSub} />
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">
              Попробовать задачу снова?
            </h3>
            <p className="text-sm leading-5 text-text-muted">
              Агент начнёт новый проход. История, комментарии и файлы сохранятся.
              Если причина не изменилась, агент может снова запросить помощь.
            </p>
          </div>
          {actionError && (
            <p className="text-sm text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          <Button
            variant="solid"
            disabled={isPending}
            onClick={() => submitSub()}
          >
            {retryMutation.isPending && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            Попробовать снова
          </Button>
          <Button variant="outline" disabled={isPending} onClick={closeSub}>
            Отмена
          </Button>
        </div>
      </BottomSheet>

      {/* Ответ агенту */}
      <BottomSheet open={subSheet?.kind === 'answer'} onClose={closeSub} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <BackToQueue onClick={closeSub} />
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">
              Ответить агенту
            </h3>
            <p className="font-mono text-xs text-text-muted">
              {subSheet ? (subSheet.item.full_id ?? subSheet.item.title) : ''}
            </p>
            <p className="text-sm leading-5 text-text-muted">
              Ответ уйдёт комментарием в задачу и попадёт агенту в контекст
              следующей попытки.
            </p>
          </div>
          <TextArea
            value={answerText}
            onChange={setAnswerText}
            placeholder="Что нужно знать агенту…"
            maxLength={MAX_ANSWER_LENGTH}
            disabled={isPending}
            aria-label="Ответ агенту"
          />
          {actionError && (
            <p className="text-xs text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          <Button
            variant="solid"
            disabled={isPending || answerText.trim().length === 0}
            onClick={() => submitSub()}
          >
            {answerMutation.isPending && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            Отправить ответ
          </Button>
          <Button variant="outline" disabled={isPending} onClick={closeSub}>
            Отмена
          </Button>
        </div>
      </BottomSheet>

      {/* Ревью-решение по сдаче */}
      <BottomSheet open={subSheet?.kind === 'review'} onClose={closeSub} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <BackToQueue onClick={closeSub} />
          <div className="flex flex-col gap-1">
            <span className="text-[15px] font-medium text-text">Ревью решения</span>
            <span className="text-[13px] text-text-muted">
              Оцените сдачу и примите решение
            </span>
          </div>
          <p className="font-mono text-xs text-text-muted">
            {subSheet ? (subSheet.item.full_id ?? subSheet.item.title) : ''}
          </p>
          {actionError && (
            <p className="text-xs text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          {showReason && (
            <div className="flex flex-col gap-3">
              <TextArea
                value={reasonText}
                onChange={setReasonText}
                placeholder="Что не так — укажите, что поправить…"
                maxLength={MAX_ANSWER_LENGTH}
                disabled={isPending}
                aria-label="Причина возврата"
              />
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  className="flex-1"
                  disabled={isPending}
                  onClick={() => {
                    setShowReason(false);
                    setReasonText('');
                  }}
                >
                  Отмена
                </Button>
                <Button
                  variant="solid"
                  className="flex-1"
                  disabled={isPending || reasonText.trim().length === 0}
                  onClick={() => submitSub()}
                >
                  Вернуть
                </Button>
              </div>
            </div>
          )}
          {!showReason && (
            <div className="flex flex-col gap-2">
              <Button
                variant="solid"
                fill="#22C573"
                textColor="#FAFAFA"
                disabled={isPending}
                onClick={() => submitSub()}
              >
                {reviewMutation.isPending ? 'Согласуем…' : '✔ Согласовать'}
              </Button>
              <Button
                variant="outline"
                disabled={isPending}
                onClick={() => setShowReason(true)}
              >
                ✖ Вернуть на доработку
              </Button>
            </div>
          )}
        </div>
      </BottomSheet>

      {/* Передать человеку / переназначить задачи перегруженного участника */}
      <BottomSheet
        open={
          subSheet?.kind === 'handoff' || subSheet?.kind === 'reassign'
        }
        onClose={closeSub}
        stacked
      >
        <div className="flex flex-col gap-4 px-4 pb-6">
          <BackToQueue onClick={closeSub} />
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">
              {subSheet?.kind === 'reassign'
                ? 'Кому передать задачи?'
                : 'Передать человеку?'}
            </h3>
            <p className="font-mono text-xs text-text-muted">
              {subSheet ? (subSheet.item.full_id ?? subSheet.item.title) : ''}
            </p>
            <p className="text-sm leading-5 text-text-muted">
              {subSheet?.kind === 'reassign'
                ? `${subSheet.item.assignee_name ?? 'Участник'} перегружен: пока нагрузка не снизится, агент не сможет назначать на него новые задачи. Задачи участника в работе и на ревью перейдут выбранному человеку. Подзадачи не трогаются.`
                : 'Агент не смог выполнить задачу. Выберите исполнителя: задача уйдёт ему без агента, история и файлы сохранятся.'}
            </p>
          </div>
          {targetsQuery.isLoading && (
            <div
              className="flex items-center gap-2 py-6 text-sm text-text-muted"
              role="status"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              Загружаем участников
            </div>
          )}
          {targetsQuery.isError && (
            <p className="text-xs text-[var(--color-priority-red-text)]" role="alert">
              Не удалось загрузить участников
            </p>
          )}
          {targetsQuery.isSuccess && targets.length === 0 && (
            <p className="text-sm text-text-muted">
              В доске нет подходящих людей
            </p>
          )}
          {targets.map((target) => (
            <Button
              key={target.id}
              variant="outline"
              disabled={isPending}
              onClick={() =>
                submitSub({
                  id: target.id,
                  name: target.display_name || 'Без имени',
                })
              }
            >
              {target.display_name || 'Без имени'}
            </Button>
          ))}
          {actionError && (
            <p className="text-xs text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          <Button variant="outline" disabled={isPending} onClick={closeSub}>
            Отмена
          </Button>
        </div>
      </BottomSheet>

      {/* ONIT-71: карточка контрольной точки */}
      <BottomSheet open={subSheet?.kind === 'checkpoint'} onClose={closeSub} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <div className="flex flex-col gap-1">
            <h3 className="text-[17px] font-semibold text-text">
              Промежуточный итог — продолжить?
            </h3>
            <p className="font-mono text-xs text-text-muted">
              {subSheet ? (subSheet.item.full_id ?? subSheet.item.title) : ''}
            </p>
          </div>

          {checkpointQuery.isLoading && (
            <div
              className="flex items-center justify-center gap-2 py-6 text-sm text-text-muted"
              role="status"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              Загружаем контрольную точку
            </div>
          )}
          {checkpointQuery.isError && (
            <p className="text-sm text-[var(--color-priority-red-text)]" role="alert">
              Не удалось загрузить контрольную точку
            </p>
          )}
          {checkpointQuery.data && (
            <div className="flex flex-col gap-3">
              {(checkpointQuery.data.report || checkpointQuery.data.summary) && (
                <p className="whitespace-pre-wrap text-sm leading-5 text-text">
                  {checkpointQuery.data.report || checkpointQuery.data.summary}
                </p>
              )}
              {checkpointQuery.data.remaining_steps.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-muted">
                    Оставшиеся шаги
                  </span>
                  <ol className="list-decimal space-y-1 pl-5 text-sm text-text">
                    {checkpointQuery.data.remaining_steps.map((step, index) => (
                      <li key={`${index}-${step.slice(0, 20)}`}>{step}</li>
                    ))}
                  </ol>
                </div>
              )}
              {checkpointQuery.data.next_action && (
                <p className="text-sm leading-5 text-text-muted">
                  Следующее действие: {checkpointQuery.data.next_action}
                </p>
              )}
              {checkpointQuery.data.attachments.length > 0 && (
                <p className="text-xs leading-4 text-text-muted">
                  Вложения:{' '}
                  {checkpointQuery.data.attachments.map((file) => file.filename).join(', ')}
                </p>
              )}
            </div>
          )}

          <TextArea
            value={checkpointComment}
            onChange={setCheckpointComment}
            placeholder="Комментарий (обязателен для «Вернуть с комментарием»)…"
            maxLength={MAX_ANSWER_LENGTH}
            disabled={isPending}
            aria-label="Комментарий к контрольной точке"
            className="min-h-[88px]"
          />
          {actionError && (
            <p className="text-xs text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          <div className="flex flex-col gap-2">
            <Button
              variant="solid"
              disabled={isPending || checkpointQuery.isLoading}
              onClick={() => submitCheckpoint('continue')}
            >
              {checkpointMutation.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              Продолжить
            </Button>
            <Button
              variant="outline"
              disabled={isPending || checkpointQuery.isLoading}
              onClick={() => submitCheckpoint('accept')}
            >
              Принять как готовое
            </Button>
            <Button
              variant="outline"
              disabled={
                isPending ||
                checkpointQuery.isLoading ||
                checkpointComment.trim().length === 0
              }
              onClick={() => submitCheckpoint('return')}
            >
              Вернуть с комментарием
            </Button>
            <Button
              variant="outline"
              disabled={isPending || checkpointQuery.isLoading}
              onClick={() => submitCheckpoint('stop')}
            >
              Остановить
            </Button>
            <p className="text-xs leading-4 text-text-muted">
              «Остановить» отменит продолжение: артефакты сохранятся, задача вернётся
              в очередь и не будет выдана агенту, пока человек не снимет метку.
            </p>
          </div>
          <Button variant="outline" disabled={isPending} onClick={closeSub}>
            Назад
          </Button>
        </div>
      </BottomSheet>

      {/* Тост (прототип .toast) */}
      {toast && (
        <div
          role="status"
          className="fixed left-1/2 z-[10050] -translate-x-1/2"
          style={{ bottom: 24, width: 'min(calc(100% - 32px), 358px)' }}
        >
          {/* Тост-всплывашка: скруглённые углы 4px (corner="none" убирает
              скошенный угол панели, оставляет радиус ДС), рамка как в прототипе. */}
          <NotchedPanel corner="none" notch={0} borderWidth={1} border="var(--color-line)" fill="var(--color-card)">
            <div
              className="flex w-full items-center justify-between gap-3"
              style={{ padding: '12px 16px' }}
            >
              <span className="text-sm leading-[18px] text-text">{toast.text}</span>
              {toast.action && (
                <button
                  type="button"
                  className="flex-none border-0 bg-transparent px-2.5 text-sm font-semibold"
                  style={{ color: 'var(--color-accent)', minHeight: 36 }}
                  onClick={() => {
                    toast.action?.run();
                    setToast(null);
                  }}
                >
                  {toast.action.label}
                </button>
              )}
            </div>
          </NotchedPanel>
        </div>
      )}
    </>
  );
}

/**
 * Строка очереди — аккордеон (прототип .row):
 * свёрнутая = один взгляд (номер, возраст, тег, название),
 * раскрытая = детали и действия.
 */
function AttentionRow({
  item,
  expanded,
  onToggle,
  onAction,
  disabled,
}: {
  item: AttentionItem;
  expanded: boolean;
  onToggle: () => void;
  onAction: (action: AttentionUiAction) => void;
  disabled: boolean;
}) {
  const age = formatAttentionAge(item.age_hours);
  const tone = ATTENTION_KIND_TONE[item.kind];
  const text = attentionRowText(item);
  const actions = rowActions(item);

  return (
    <NotchedPanel
      corner="panel"
      notch={8}
      borderWidth={1}
      border="var(--color-line)"
      fill="var(--color-surface)"
    >
      <article
        className="flex flex-col"
        aria-label={`${ATTENTION_KIND_LABEL[item.kind]} ${item.full_id ?? ''}: ${attentionItemTitle(item)}`}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex w-full flex-col gap-1.5 border-0 bg-transparent p-3 text-left"
        >
          <span className="flex items-center justify-between gap-2">
            <span
              className="font-mono text-xs"
              style={{
                color: (item.age_hours ?? 0) >= 24 ? 'var(--color-text)' : 'var(--color-text-muted)',
                fontWeight: (item.age_hours ?? 0) >= 24 ? 600 : undefined,
              }}
            >
              {item.full_id ? `${item.full_id} · ` : ''}
              {age ? `ждёт ${age}` : ''}
            </span>
            <span
              className="inline-flex items-center rounded-[4px] border px-1.5 py-0.5 text-xs font-medium leading-[14px]"
              style={ATTENTION_TAG_STYLE[tone]}
            >
              {ATTENTION_KIND_LABEL[item.kind]}
            </span>
          </span>

          <span className="flex items-start justify-between gap-2">
            <h3
              className={`text-[15px] font-medium leading-5 text-text ${
                expanded ? '' : 'line-clamp-1'
              }`}
            >
              {attentionItemTitle(item)}
            </h3>
            <ChevronDown
              width={16}
              height={16}
              className={`flex-none transition-transform ${
                expanded ? 'rotate-180' : ''
              }`}
              style={{ color: '#8B8B8B', marginTop: 2 }}
              aria-hidden="true"
            />
          </span>
        </button>

        {expanded && (
          <div className="flex flex-col gap-3 px-3 pb-3">
            <div className="flex flex-col gap-1">
              <span className="text-sm leading-[18px] text-text">{text.l1}</span>
              {text.l2 && (
                <span className="text-xs leading-[14px] text-text-muted">{text.l2}</span>
              )}
            </div>

            {text.hint && (
              <p
                className="rounded-[4px] border p-2 text-xs leading-4 text-text"
                style={{
                  borderColor: 'var(--color-line)',
                  background: 'var(--color-surface)',
                }}
              >
                {text.hint}
              </p>
            )}

            <div
              className="grid gap-2"
              style={{ gridTemplateColumns: '1.3fr 1fr' }}
            >
              {actions.map((action, index) => (
                <ActionButton
                  key={action.action}
                  action={action.action}
                  variant={action.variant}
                  short={action.short}
                  label={action.label}
                  span2={action.span2}
                  unavailable={action.unavailable}
                  disabled={disabled}
                  onClick={() => onAction(action.action)}
                  className={index === 0 ? '' : 'col-start-auto'}
                />
              ))}
            </div>

            {/* Отложить до завтра — ghost-кнопка (прототип .btn.ghost) */}
            {!item.snoozed && (
              <button
                type="button"
                disabled={disabled}
                onClick={() => onAction('snooze')}
                className="flex min-h-10 w-full items-center justify-center border-0 bg-transparent p-0 text-[13px] font-medium text-text-muted"
              >
                {ATTENTION_ACTION_LABEL.snooze}
              </button>
            )}
          </div>
        )}
      </article>
    </NotchedPanel>
  );
}

/**
 * Набор действий строки — по виду сигнала (прототип renderQueue).
 *
 * Список берётся у API (attentionItemActions): кнопка, которой сервер не
 * умеет отвечать, хуже отсутствующей.
 */
function rowActions(item: AttentionItem): Array<{
  action: AttentionUiAction;
  variant: 'solid' | 'outline';
  short?: string;
  label?: string;
  span2?: boolean;
  unavailable?: boolean;
}> {
  if (item.snoozed) {
    return [{ action: 'unsnooze', variant: 'outline' }];
  }

  const allowed = new Set(attentionItemActions(item));
  const layout: Array<{
    action: AttentionUiAction;
    variant: 'solid' | 'outline';
    short?: string;
    label?: string;
    span2?: boolean;
    unavailable?: boolean;
  }> = [];

  switch (item.kind) {
    case 'decision':
    case 'question':
      layout.push(
        { action: 'answer', variant: 'solid' },
        { action: 'open', variant: 'outline', short: 'Открыть' },
      );
      break;
    case 'failed':
      // «Снять задачу с агента» — длинная подпись, ей нужна вся ширина строки,
      // поэтому в узкую колонку уходит «Открыть».
      layout.push(
        { action: 'retry', variant: 'solid', short: 'Повторить' },
        { action: 'open', variant: 'outline', short: 'Открыть' },
        { action: 'release_task', variant: 'outline', short: 'Снять', span2: true },
      );
      break;
    case 'unblocked':
      layout.push(
        { action: 'return_to_work', variant: 'solid', short: 'В работу' },
        { action: 'open', variant: 'outline', short: 'Открыть' },
      );
      break;
    case 'review':
      layout.push(
        { action: 'review', variant: 'solid', short: 'Решение' },
        { action: 'open', variant: 'outline', short: 'Открыть' },
      );
      break;
    case 'checkpoint':
      layout.push(
        { action: 'checkpoint', variant: 'solid', short: 'Продолжить?' },
        { action: 'open', variant: 'outline', short: 'Открыть' },
      );
      break;
    case 'overload':
      layout.push({ action: 'reassign', variant: 'solid' });
      break;
    case 'stopped':
      // «Продолжить» неактивна без доступных агентов, но остаётся кликабельной —
      // по нажатию показываем небольшой алерт «Нет доступных агентов для продолжения».
      layout.push(
        {
          action: 'resume',
          variant: 'solid',
          short: 'Продолжить',
          unavailable: item.resume_available === false,
        },
        { action: 'open', variant: 'outline', short: 'Открыть' },
        {
          action: 'release_task',
          variant: 'outline',
          short: 'Снять задачу',
          label: 'Снять задачу',
          span2: true,
        },
      );
      break;
    default:
      layout.push({ action: 'open', variant: 'outline', short: 'Открыть' });
      break;
  }

  return layout.filter((entry) => allowed.has(entry.action));
}

/**
 * Кнопка действия с подменой подписи на короткую, если длинная не влезла
 * (прототип fitLabels: «Попробовать снова» → «Повторить»).
 */
function ActionButton({
  action,
  variant,
  short,
  label,
  span2,
  unavailable,
  disabled,
  onClick,
}: {
  action: AttentionUiAction;
  variant: 'solid' | 'outline';
  short?: string;
  label?: string;
  span2?: boolean;
  unavailable?: boolean;
  disabled: boolean;
  onClick: () => void;
  className?: string;
}) {
  const labelRef = useRef<HTMLSpanElement>(null);
  const [useShort, setUseShort] = useState(false);
  const long = label ?? ATTENTION_ACTION_LABEL[action];

  useEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    const check = () => setUseShort(el.scrollWidth > el.clientWidth + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [long, short]);

  return (
    <Button
      variant={variant}
      disabled={disabled}
      aria-disabled={unavailable ? 'true' : undefined}
      onClick={onClick}
      className={`h-11 ${span2 ? 'col-span-2' : ''} ${unavailable ? 'opacity-40' : ''}`}
    >
      <span
        ref={labelRef}
        className="block w-full overflow-hidden text-center whitespace-nowrap"
      >
        {useShort && short ? short : long}
      </span>
    </Button>
  );
}

/** «← Очередь» — возврат из подшторки к списку (прототип .back). */
function BackToQueue({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-mt-1 -mb-2 inline-flex items-center gap-1 self-start border-0 bg-transparent p-0 text-[13px] font-medium text-text-muted"
    >
      <ChevronDown
        width={16}
        height={16}
        style={{ transform: 'rotate(90deg)' }}
        aria-hidden="true"
      />
      Очередь
    </button>
  );
}

/**
 * «Показать ещё N»: кнопка + автоподгрузка, когда она доходит до видимой
 * области шторки (прототип IntersectionObserver).
 */
function MoreButton({
  rootRef,
  remaining,
  loading,
  onLoad,
}: {
  /** Прокручиваемая область списка — корень наблюдателя. */
  rootRef?: React.RefObject<HTMLDivElement | null>;
  remaining: number;
  loading: boolean;
  onLoad: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting) && !loading) onLoad();
      },
      { root: rootRef?.current ?? undefined, rootMargin: '120px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, onLoad, rootRef]);

  return (
    <div ref={ref} style={{ marginTop: 8 }}>
      <Button variant="outline" disabled={loading} onClick={onLoad}>
        {loading ? 'Загружаем…' : `Показать ещё ${remaining}`}
      </Button>
    </div>
  );
}
