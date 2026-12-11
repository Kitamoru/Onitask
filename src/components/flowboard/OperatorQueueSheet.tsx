'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button, Card, SectionHeader, TextArea } from '@/components/ui/desk-ui';
import {
  getAllEscalations,
  getEscalations,
  getHandoffTargets,
  handoffEscalation,
  retryEscalation,
} from '@/lib/api/escalations';
import { formatEscalationAge } from '@/lib/escalations';
import type { EscalationQueueItem } from '@/types/escalations';

export interface OperatorQueueSheetProps {
  open: boolean;
  onClose: () => void;
  workspaceId?: string;
  scope?: 'workspace' | 'all';
  onOpenTask: (item: EscalationQueueItem) => void;
  onRetried: (taskId: string, version: number, updatedAt: string) => void;
  /** ONIT-84: задача передана человеку — вызывающий обновляет исполнителя. */
  onHandedOff?: (taskId: string, assignedTo: string, version: number, updatedAt: string) => void;
}

const MAX_ANSWER_LENGTH = 2000;

export function OperatorQueueSheet({ open, onClose, workspaceId, scope = 'workspace', onOpenTask, onRetried, onHandedOff }: OperatorQueueSheetProps) {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ['escalations', scope, workspaceId ?? 'all'] as const, [scope, workspaceId]);
  const [retryItem, setRetryItem] = useState<EscalationQueueItem | null>(null);
  const [answerItem, setAnswerItem] = useState<EscalationQueueItem | null>(null);
  const [answerText, setAnswerText] = useState('');
  const [handoffItem, setHandoffItem] = useState<EscalationQueueItem | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const query = useQuery({
    queryKey,
    queryFn: () => scope === 'all' ? getAllEscalations() : getEscalations(workspaceId!),
    // Keep the queue warm while the active board is mounted. The bottom sheet
    // can then render cached cards immediately instead of replacing its title,
    // loader and empty content after the first API response.
    enabled: scope === 'all' || Boolean(workspaceId),
    staleTime: 15_000,
  });
  const retryMutation = useMutation({
    // Обёртка обязательна: react-query передаёт вторым аргументом контекст,
    // а retryEscalation вторым аргументом принимает ответ агента.
    mutationFn: (taskId: string) => retryEscalation(taskId),
    onSuccess: (result) => {
      onRetried(result.task_id, result.version, result.updated_at);
      setRetryItem(null);
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : 'Не удалось запустить задачу повторно');
      void queryClient.invalidateQueries({ queryKey });
    },
  });
  // ONIT-84: ответ агенту — тот же атомарный RPC, но с текстом ответа.
  const answerMutation = useMutation({
    mutationFn: ({ taskId, answer }: { taskId: string; answer: string }) =>
      retryEscalation(taskId, answer),
    onSuccess: (result) => {
      onRetried(result.task_id, result.version, result.updated_at);
      setAnswerItem(null);
      setAnswerText('');
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : 'Не удалось отправить ответ');
      void queryClient.invalidateQueries({ queryKey });
    },
  });
  const handoffMutation = useMutation({
    mutationFn: ({ taskId, targetWorkerId }: { taskId: string; targetWorkerId: string }) =>
      handoffEscalation(taskId, targetWorkerId),
    onSuccess: (result) => {
      onRetried(result.task_id, result.version, result.updated_at);
      onHandedOff?.(result.task_id, result.assigned_to, result.version, result.updated_at);
      setHandoffItem(null);
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : 'Не удалось передать задачу');
      void queryClient.invalidateQueries({ queryKey });
    },
  });
  const targetsQuery = useQuery({
    queryKey: ['handoff-targets', handoffItem?.workspace_id ?? null],
    queryFn: () => getHandoffTargets(handoffItem!.workspace_id),
    enabled: Boolean(handoffItem),
    staleTime: 30_000,
  });
  const items = query.data?.items ?? [];
  const isRetrying = (taskId: string) => retryMutation.isPending && retryMutation.variables === taskId;

  const handleOpenTask = (item: EscalationQueueItem) => {
    onClose();
    onOpenTask(item);
  };
  const confirmRetry = () => {
    if (retryItem?.can_retry) retryMutation.mutate(retryItem.id);
  };
  const submitAnswer = () => {
    const answer = answerText.trim();
    if (!answerItem || answer.length === 0 || answerMutation.isPending) return;
    answerMutation.mutate({ taskId: answerItem.id, answer });
  };
  const closeAnswer = () => {
    if (answerMutation.isPending) return;
    setAnswerItem(null);
    setAnswerText('');
    setActionError(null);
  };
  const closeHandoff = () => {
    if (handoffMutation.isPending) return;
    setHandoffItem(null);
    setActionError(null);
  };

  return (
    <>
      <BottomSheet open={open} onClose={onClose}>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <SectionHeader title={`${scope === 'all' ? 'Все эскалации' : 'Эскалации'}${items.length > 0 ? ` · ${items.length}` : ''}`} />
          {query.isLoading && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-text-muted" role="status">
              <Loader2 className="h-4 w-4 animate-spin" />Загружаем эскалации
            </div>
          )}
          {query.isError && (
            <div className="flex flex-col items-center gap-3 py-8 text-center" role="alert">
              <p className="text-sm text-text-muted">Не удалось загрузить эскалации</p>
              <Button variant="outline" onClick={() => void query.refetch()}>Попробовать ещё раз</Button>
            </div>
          )}
          {query.isSuccess && items.length === 0 && (
            <Card notch={8}>
              <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
                <p className="text-sm font-medium text-text">Нет задач, ожидающих решения</p>
                <p className="text-body-sm text-text-muted">Все задачи продолжают выполняться</p>
              </div>
            </Card>
          )}
          {items.map((item) => (
            <Card key={item.id} notch={8}>
              <article className="flex flex-col gap-3 p-4" aria-label={`Эскалация ${item.full_id}: ${item.title}`}>
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-xs text-text-muted">
                    {scope === 'all' ? `${item.workspace_name} · ${item.full_id}` : item.full_id}
                  </span>
                  <h3 className="text-[15px] font-medium text-text">{item.title}</h3>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-sm text-text">◆ Агент «{item.agent_name || 'без имени'}»</span>
                  <span className="text-sm text-text-muted">Агент остановился и ждёт вашего решения.</span>
                  <span className="text-body-sm text-text-muted">Причина: {item.reason_label.toLocaleLowerCase('ru-RU')}</span>
                  <span className="text-body-sm text-text-muted">В ожидании {formatEscalationAge(item.hours_pending)}</span>
                </div>
                {item.suggested_action && <p className="rounded border border-line bg-surface px-3 py-2 text-body-sm text-text">{item.suggested_action}</p>}
                {(item.reason === 'max_attempts' || item.reason === 'unsupported_task') && (
                  <div className="flex flex-col gap-1 border-l-2 border-[var(--color-priority-amber-border)] pl-3">
                    {item.nack_reason && <p className="text-body-sm text-text-muted">Последняя попытка: {item.nack_reason}</p>}
                    {item.nack_detail && <p className="break-words text-body-sm text-text-muted">Детали: {item.nack_detail}</p>}
                  </div>
                )}
                {item.is_blocked && <p className="text-body-sm text-[var(--color-blocked-badge-text)]">Сначала проверьте связанные задачи</p>}
                {actionError && retryMutation.variables === item.id && <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">{actionError}</p>}
                <Button variant="solid" disabled={!item.can_retry || retryMutation.isPending} onClick={() => { setActionError(null); setRetryItem(item); }}>
                  {isRetrying(item.id) && <Loader2 className="h-4 w-4 animate-spin" />}Попробовать снова
                </Button>
                <Button
                  variant="outline"
                  disabled={!item.can_retry || answerMutation.isPending}
                  onClick={() => { setActionError(null); setAnswerText(''); setAnswerItem(item); }}
                >
                  Ответить агенту
                </Button>
                <Button
                  variant="outline"
                  disabled={item.column === 'done' || handoffMutation.isPending}
                  onClick={() => { setActionError(null); setHandoffItem(item); }}
                >
                  Передать человеку
                </Button>
                <Button variant="outline" onClick={() => handleOpenTask(item)}>Открыть задачу</Button>
              </article>
            </Card>
          ))}
        </div>
      </BottomSheet>
      <BottomSheet
        open={Boolean(retryItem)}
        onClose={() => { if (!retryMutation.isPending) setRetryItem(null); }}
        stacked
      >
        <div className="flex flex-col gap-4 px-4 pb-6">
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">Попробовать задачу снова?</h3>
            <p className="text-sm leading-5 text-text-muted">
              Агент начнёт новый проход. История, комментарии и файлы сохранятся.
              Если причина не изменилась, агент может снова запросить помощь.
            </p>
          </div>
          {actionError && retryItem && (
            <p className="text-sm text-[var(--color-priority-red-text)]" role="alert">
              {actionError}
            </p>
          )}
          <Button
            variant="solid"
            disabled={retryMutation.isPending || !retryItem?.can_retry}
            onClick={confirmRetry}
          >
            {retryMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Попробовать снова
          </Button>
          <Button
            variant="outline"
            disabled={retryMutation.isPending}
            onClick={() => setRetryItem(null)}
          >
            Отмена
          </Button>
        </div>
      </BottomSheet>
      <BottomSheet open={Boolean(answerItem)} onClose={closeAnswer} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">Ответить агенту</h3>
            <p className="text-sm leading-5 text-text-muted">
              Ответ уйдёт комментарием в задачу и попадёт агенту в контекст следующей попытки.
            </p>
          </div>
          <TextArea
            value={answerText}
            onChange={setAnswerText}
            placeholder="Что нужно знать агенту…"
            maxLength={MAX_ANSWER_LENGTH}
            disabled={answerMutation.isPending}
            aria-label="Ответ агенту"
          />
          {actionError && (
            <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">{actionError}</p>
          )}
          <Button
            variant="solid"
            disabled={answerMutation.isPending || answerText.trim().length === 0}
            onClick={submitAnswer}
          >
            {answerMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}Отправить ответ
          </Button>
          <Button variant="outline" disabled={answerMutation.isPending} onClick={closeAnswer}>
            Отмена
          </Button>
        </div>
      </BottomSheet>
      <BottomSheet open={Boolean(handoffItem)} onClose={closeHandoff} stacked>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <div className="flex flex-col gap-2">
            <h3 className="text-[17px] font-semibold text-text">Передать человеку?</h3>
            <p className="text-sm leading-5 text-text-muted">
              Агент не смог выполнить задачу. Выберите исполнителя: задача уйдёт ему без агента,
              история и файлы сохранятся.
            </p>
          </div>
          {targetsQuery.isLoading && (
            <div className="flex items-center gap-2 py-6 text-sm text-text-muted" role="status">
              <Loader2 className="h-4 w-4 animate-spin" />Загружаем участников
            </div>
          )}
          {targetsQuery.isError && (
            <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">
              Не удалось загрузить участников
            </p>
          )}
          {targetsQuery.isSuccess && targetsQuery.data.length === 0 && (
            <p className="text-sm text-text-muted">В доске нет активных людей</p>
          )}
          {(targetsQuery.data ?? []).map((target) => (
            <Button
              key={target.id}
              variant="outline"
              disabled={handoffMutation.isPending}
              onClick={() => {
                if (handoffItem) {
                  handoffMutation.mutate({ taskId: handoffItem.id, targetWorkerId: target.id });
                }
              }}
            >
              {handoffMutation.isPending && handoffMutation.variables?.targetWorkerId === target.id && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {target.display_name || 'Без имени'}
            </Button>
          ))}
          {actionError && (
            <p className="text-body-sm text-[var(--color-priority-red-text)]" role="alert">{actionError}</p>
          )}
          <Button variant="outline" disabled={handoffMutation.isPending} onClick={closeHandoff}>
            Отмена
          </Button>
        </div>
      </BottomSheet>
    </>
  );
}
