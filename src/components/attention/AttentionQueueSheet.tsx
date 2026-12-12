'use client';

import { useEffect, useMemo, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button, Card, SectionHeader, Segments, TextArea } from '@/components/ui/desk-ui';
import { getAttentionQueue, runAttentionAction } from '@/lib/api/attention';
import { getHandoffTargets, handoffEscalation, retryEscalation } from '@/lib/api/escalations';
import {
  ATTENTION_ACTION_LABEL,
  ATTENTION_KIND_LABEL,
  attentionItemActions,
  formatAttentionAge,
} from '@/lib/attention';
import type { AttentionFilter, AttentionItem, AttentionUiAction } from '@/types/attention';

const MAX_ANSWER_LENGTH = 2000;
const PAGE_SIZE = 20;

type SubSheetKind = 'retry' | 'answer' | 'handoff' | 'reassign';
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
 * F-5: Префетчинг — очередь загружается при монтировании компонента (enabled
 * не зависит от `open`), поэтому к моменту открытия шторки данные уже в кэше
 * React Query и шторка не пролагивает.
 *
 * F-6: min-height на контентной обёртке сохраняет стабильную высоту шторки при
 * переключении вкладок (пустая вкладка «Люди» не сжимает панель).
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
  const [subSheet, setSubSheet] = useState<SubSheet>(null);
  const [answerText, setAnswerText] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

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

  const invalidate = () => {
    // Шторка и счётчик виджета живут под разными ключами (разная форма данных),
    // поэтому инвалидируем оба.
    void queryClient.invalidateQueries({
      queryKey: ['attention-queue', scope, workspaceId ?? 'all'],
    });
    void queryClient.invalidateQueries({
      queryKey: ['attention-counters', scope, workspaceId ?? 'all'],
    });
  };

  const closeSub = () => {
    setSubSheet(null);
    setAnswerText('');
    setActionError(null);
  };

  const finish = (item: AttentionItem | undefined) => {
    closeSub();
    invalidate();
    if (item) onTaskChanged?.(item);
  };

  const retryMutation = useMutation({
    mutationFn: (taskId: string) => retryEscalation(taskId),
    onSuccess: () => finish(subSheet?.item),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось запустить задачу повторно',
      ),
  });

  const answerMutation = useMutation({
    mutationFn: ({ taskId, answer }: { taskId: string; answer: string }) =>
      retryEscalation(taskId, answer),
    onSuccess: () => finish(subSheet?.item),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось отправить ответ',
      ),
  });

  const handoffMutation = useMutation({
    mutationFn: ({
      taskId,
      targetWorkerId,
    }: { taskId: string; targetWorkerId: string }) =>
      handoffEscalation(taskId, targetWorkerId),
    onSuccess: () => finish(subSheet?.item),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось передать задачу',
      ),
  });

  const actionMutation = useMutation({
    mutationFn: (params: {
      item: AttentionItem;
      action: 'return_to_work' | 'reassign';
      targetWorkerId?: string;
    }) =>
      runAttentionAction({
        workspaceId: params.item.workspace_id,
        kind: params.item.kind,
        refId: params.item.ref_id,
        action: params.action,
        targetWorkerId: params.targetWorkerId,
      }),
    onSuccess: (_result, variables) => finish(variables.item),
    onError: (error) =>
      setActionError(
        error instanceof Error ? error.message : 'Не удалось выполнить действие',
      ),
  });

  const isPending =
    retryMutation.isPending ||
    answerMutation.isPending ||
    handoffMutation.isPending ||
    actionMutation.isPending;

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
    setSubSheet({ kind, item });
  };

  const handleAction = (action: AttentionUiAction, item: AttentionItem) => {
    if (action === 'open') {
      onClose();
      onOpenTask(item);
      return;
    }
    if (action === 'return_to_work') {
      setActionError(null);
      actionMutation.mutate({ item, action: 'return_to_work' });
      return;
    }
    openSub(action, item);
  };

  const submitSub = (targetWorkerId?: string) => {
    if (!subSheet || isPending) return;
    const { item, kind } = subSheet;
    if (kind === 'retry' && item.task_id) {
      retryMutation.mutate(item.task_id);
      return;
    }
    if (kind === 'answer' && item.task_id) {
      const answer = answerText.trim();
      if (answer.length === 0) return;
      answerMutation.mutate({ taskId: item.task_id, answer });
      return;
    }
    if (kind === 'handoff' && item.task_id && targetWorkerId) {
      handoffMutation.mutate({ taskId: item.task_id, targetWorkerId });
      return;
    }
    if (kind === 'reassign' && targetWorkerId) {
      actionMutation.mutate({ item, action: 'reassign', targetWorkerId });
    }
  };

  const targets = (targetsQuery.data ?? []).filter((target) =>
    subSheet?.kind === 'reassign'
      ? target.id !== subSheet.item.ref_id
      : true,
  );

  return (
    <>
      <BottomSheet open={open} onClose={onClose}>
        {/* min-height сохраняет стабильную высоту шторки при переключении
            вкладок (например, пустая вкладка «Люди» не сжимает панель) */}
        <div className="flex flex-col gap-4 px-4 pb-6 min-h-[35vh]">
          <SectionHeader
            title={`Требует внимания${total > 0 ? ` · ${total}` : ''}`}
          />
          <Segments<AttentionFilter>
            options={[
              { value: 'all', label: 'Все' },
              { value: 'agents', label: 'Агенты' },
              { value: 'humans', label: 'Люди' },
            ]}
            value={filter}
            onChange={setFilter}
          />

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
              <Button
                variant="outline"
                onClick={() => void query.refetch()}
              >
                Попробовать ещё раз
              </Button>
            </div>
          )}
          {query.isSuccess && items.length === 0 && (
            <Card notch={8}>
              <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
                <p className="text-sm font-medium text-text">
                  Ничего не ждёт вашего решения
                </p>
                <p className="text-body-sm text-text-muted">
                  Все задачи продолжают выполняться
                </p>
              </div>
            </Card>
          )}

          {items.map((item) => {
            const age = formatAttentionAge(item.age_hours);
            const actions = attentionItemActions(item);
            const ordered = [
              ...actions.filter((action) => action !== 'open'),
              ...actions.filter((action) => action === 'open'),
            ];
            return (
              <Card key={item.id} notch={8}>
                <article
                  className="flex flex-col gap-3 p-4"
                  aria-label={`${ATTENTION_KIND_LABEL[item.kind]}: ${item.title}`}
                >
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-text-muted">
                      {ATTENTION_KIND_LABEL[item.kind]}
                      {item.waiting_for === 'agent'
                        ? ' · ждёт агента'
                        : ' · ждёт человека'}
                    </span>
                    <h3 className="text-[15px] font-medium text-text">
                      {item.title}
                    </h3>
                  </div>
                  {(item.meta || age) && (
                    <div className="flex flex-col gap-1">
                      {item.meta && (
                        <span className="text-body-sm text-text-muted">
                          {item.meta}
                        </span>
                      )}
                      {age && (
                        <span className="text-body-sm text-text-muted">
                          В ожидании: {age}
                        </span>
                      )}
                    </div>
                  )}
                  {ordered.map((action, index) => (
                    <Button
                      key={action}
                      variant={
                        index === 0 && action !== 'open' ? 'solid' : 'outline'
                      }
                      disabled={isPending}
                      onClick={() => handleAction(action, item)}
                    >
                      {action === 'return_to_work' &&
                        actionMutation.isPending && (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        )}
                      {ATTENTION_ACTION_LABEL[action]}
                    </Button>
                  ))}
                </article>
              </Card>
            );
          })}

          {query.hasNextPage && (
            <Button
              variant="outline"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              Показать ещё
            </Button>
          )}
        </div>
      </BottomSheet>

      {/* Подтверждение повтора */}
      <BottomSheet open={subSheet?.kind === 'retry'} onClose={closeSub} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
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
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">
              Ответить агенту
            </h3>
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
            <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">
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

      {/* Передать человеку / переназначить задачи перегруженного участника */}
      <BottomSheet
        open={
          subSheet?.kind === 'handoff' || subSheet?.kind === 'reassign'
        }
        onClose={closeSub}
        stacked
      >
        <div className="flex flex-col gap-4 px-4 pb-6">
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">
              {subSheet?.kind === 'reassign'
                ? 'Переназначить задачи?'
                : 'Передать человеку?'}
            </h3>
            <p className="text-sm leading-5 text-text-muted">
              {subSheet?.kind === 'reassign'
                ? 'Задачи участника в работе и на ревью перейдут выбранному человеку. Подзадачи не трогаются.'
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
            <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">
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
              onClick={() => submitSub(target.id)}
            >
              {target.display_name || 'Без имени'}
            </Button>
          ))}
          {actionError && (
            <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          <Button variant="outline" disabled={isPending} onClick={closeSub}>
            Отмена
          </Button>
        </div>
      </BottomSheet>
    </>
  );
}
