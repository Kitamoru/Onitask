import type {
  AttentionFilter,
  AttentionKind,
  AttentionPage,
} from '@/types/attention';
import { getCurrentInitData } from '@/lib/telegramInitData';

/**
 * Клиент очереди «Требует внимания» (ONIT-82 / ONIT-89).
 *
 * Авторизация — как у остальных ручек: `x-init-data` + `init_data` в теле
 * (роут очереди читает тело, роут действия — заголовок либо тело).
 */


/** Тексты для служебных кодов ответа — пользователю показываем понятное. */
const ATTENTION_ERROR_TEXTS: Record<string, string> = {
  attention_unavailable: 'Очередь временно недоступна — сервер не отвечает.',
  no_available_agent: 'Нет доступных агентов для продолжения',
};

function getErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === 'string' && error) {
      return ATTENTION_ERROR_TEXTS[error] ?? error;
    }
  }
  return fallback;
}

export interface AttentionQueueParams {
  scope: 'workspace' | 'all';
  workspaceId?: string;
  filter?: AttentionFilter;
  limit?: number;
  cursor?: string | null;
}

export async function getAttentionQueue(params: AttentionQueueParams): Promise<AttentionPage> {
  const initData = getCurrentInitData();
  const response = await fetch('/api/attention/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-init-data': initData },
    body: JSON.stringify({
      init_data: initData,
      scope: params.scope,
      ...(params.scope === 'workspace' ? { workspace_id: params.workspaceId } : {}),
      filter: params.filter ?? 'all',
      limit: params.limit ?? 20,
      cursor: params.cursor ?? null,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось загрузить очередь'));
  }
  return (payload as { data: AttentionPage }).data;
}

export interface AttentionActionParams {
  workspaceId: string;
  kind: AttentionKind;
  refId: string;
  action: 'return_to_work' | 'reassign' | 'snooze' | 'unsnooze' | 'release_task' | 'resume' | 'answer';
  targetWorkerId?: string;
  /** Ответ на вопрос агента (kind='question', action='answer'). */
  answer?: string;
}

export interface AttentionActionResult {
  kind: AttentionKind;
  action: string;
  ref_id: string;
  task_id?: string;
  target_worker_id?: string;
  /** ONIT-86: имя агента, на которого переназначена остановленная задача. */
  target_agent_name?: string;
  reassigned?: { assigned: number; review: number };
  /** Срок откладывания (ISO) — для тоста «Отложено до завтра». */
  snoozed_until?: string | null;
}

export async function runAttentionAction(
  params: AttentionActionParams,
): Promise<AttentionActionResult> {
  const initData = getCurrentInitData();
  const response = await fetch('/api/attention/queue/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-init-data': initData },
    body: JSON.stringify({
      init_data: initData,
      workspace_id: params.workspaceId,
      kind: params.kind,
      ref_id: params.refId,
      action: params.action,
      ...(params.targetWorkerId ? { target_worker_id: params.targetWorkerId } : {}),
      ...(params.answer !== undefined ? { answer: params.answer } : {}),
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getErrorMessage(payload, 'Не удалось выполнить действие'));
  }
  return (payload as { data: AttentionActionResult }).data;
}
