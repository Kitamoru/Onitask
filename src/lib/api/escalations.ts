import type {
  CheckpointDecisionAction,
  CheckpointDecisionResponse,
  CheckpointDetails,
  CheckpointDetailsResponse,
  HandoffEscalationResponse,
  HandoffTarget,
  RetryEscalationResponse,
  UnblockTaskResponse,
} from '@/types/escalations';
import { escalationReasonLabel, escalationSummary } from '@/lib/escalations';
import { getCurrentInitData } from '@/lib/telegramInitData';


function getErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === 'string' && error) return error;
  }
  return fallback;
}

export async function retryEscalation(
  taskId: string,
  answer?: string,
): Promise<RetryEscalationResponse> {
  const initData = getCurrentInitData();
  const response = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/escalations/retry`,
    {
      method: 'POST',
      headers: {
        'x-init-data': initData,
        ...(answer ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(answer ? { body: JSON.stringify({ answer }) } : {}),
    },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось запустить задачу повторно'));
  }
  return payload as RetryEscalationResponse;
}

/** ONIT-84: передать задачу человеку (агент снимается). */
export async function handoffEscalation(
  taskId: string,
  targetWorkerId: string,
): Promise<HandoffEscalationResponse> {
  const initData = getCurrentInitData();
  const response = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/escalations/handoff`,
    {
      method: 'POST',
      headers: { 'x-init-data': initData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_worker_id: targetWorkerId }),
    },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось передать задачу'));
  }
  return payload as HandoffEscalationResponse;
}

/** Активные люди доски — кандидаты для передачи задачи. */
export async function getHandoffTargets(workspaceId: string): Promise<HandoffTarget[]> {
  const initData = getCurrentInitData();
  const response = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members`,
    { headers: { 'x-init-data': initData } },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось загрузить участников'));
  }
  const workers = (payload as { workers?: unknown }).workers;
  return Array.isArray(workers) ? (workers as HandoffTarget[]) : [];
}

export { escalationReasonLabel, escalationSummary };

/** ONIT-71: данные контрольной точки для карточки оператора. */
export async function getCheckpointDetails(taskId: string): Promise<CheckpointDetails> {
  const initData = getCurrentInitData();
  const response = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/escalations/checkpoint`,
    { headers: { 'x-init-data': initData } },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось загрузить контрольную точку'));
  }
  return (payload as CheckpointDetailsResponse).checkpoint;
}

/** ONIT-71: решение оператора по контрольной точке (continue|accept|return|stop). */
export async function checkpointDecision(
  taskId: string,
  action: CheckpointDecisionAction,
  comment?: string,
): Promise<CheckpointDecisionResponse> {
  const initData = getCurrentInitData();
  const trimmed = comment?.trim();
  const response = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/escalations/checkpoint`,
    {
      method: 'POST',
      headers: { 'x-init-data': initData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...(trimmed ? { comment: trimmed } : {}) }),
    },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось выполнить действие контрольной точки'));
  }
  return payload as CheckpointDecisionResponse;
}

/** ONIT-71: человек снимает метку dispatch_blocked и возвращает задачу в работу. */
export async function unblockTask(taskId: string): Promise<UnblockTaskResponse> {
  const initData = getCurrentInitData();
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/unblock`, {
    method: 'POST',
    headers: { 'x-init-data': initData },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось снять блокировку задачи'));
  }
  return payload as UnblockTaskResponse;
}
