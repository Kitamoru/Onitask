// src/lib/server/assistant/deleteConfirmation.ts
// Подтверждение удаления задачи в чате: «подтверждаю» / «отмена».

import type { AssistantAccessMode } from './policy';
import {
  findPendingDeletionForConfirmation,
  updatePendingDeletion,
} from './deletions';
import { confirmAssistantDeletion } from './actions';

export type AssistantDeletionDecision = 'confirm' | 'cancel';

export function parseAssistantDeletionConfirmation(
  text: string,
): AssistantDeletionDecision | null {
  const value = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!value) return null;
  if (/^(отмена|отменить|нет|не удаляй|не надо)(?=\s|$|[.,!?])/.test(value)) {
    return 'cancel';
  }
  if (/^(да|подтверждаю|подтвердить|подтверди|удали|удалить|удаляй)(?=\s|$|[.,!?])/.test(value)) {
    return 'confirm';
  }
  return null;
}

export function extractFullIdHint(text: string): string | null {
  const match = String(text ?? '').match(/\b[A-ZА-ЯЁ]{2,8}-\d{1,6}\b/i);
  return match ? match[0] : null;
}

const DELETE_ERROR_TEXT: Record<string, string> = {
  forbidden: 'у спросившего нет прав удалить эту задачу.',
  version_conflict: 'задача изменилась после запроса — попросите удалить её заново.',
  task_not_found: 'задача уже удалена или не найдена.',
  pending_expired: 'время на подтверждение истекло — попросите удалить задачу заново.',
  pending_not_found: 'запрос на удаление не найден.',
  pending_not_pending: 'запрос на удаление уже обработан.',
  database_error: 'ошибка базы данных, попробуйте позже.',
};

export async function handleAssistantDeletionConfirmation(params: {
  workspaceId: string;
  chatId: number;
  telegramUserId: number;
  baseQuestion: string;
  accessMode: AssistantAccessMode;
  agentName: string;
  reply: (text: string) => Promise<void>;
}): Promise<boolean> {
  const decision = parseAssistantDeletionConfirmation(params.baseQuestion);
  if (!decision) return false;

  const pending = await findPendingDeletionForConfirmation({
    workspaceId: params.workspaceId,
    chatId: params.chatId,
    telegramUserId: params.telegramUserId,
    taskFullIdHint: extractFullIdHint(params.baseQuestion),
  });
  if (!pending) return false;

  if (decision === 'cancel') {
    await updatePendingDeletion(pending.id, {
      status: 'cancelled',
      resolved_at: new Date().toISOString(),
    });
    await params.reply('Удаление отменено.');
    return true;
  }

  if (params.accessMode !== 'edit_delete') {
    await updatePendingDeletion(pending.id, {
      status: 'cancelled',
      error: 'access_mode_changed',
      resolved_at: new Date().toISOString(),
    });
    await params.reply('Удаление отменено: режим доступа ассистента изменён.');
    return true;
  }

  const result = await confirmAssistantDeletion({
    pendingId: pending.id,
    workspaceId: params.workspaceId,
    telegramUserId: params.telegramUserId,
    agentName: params.agentName,
  });
  if (result.ok) {
    const fullId = result.task_full_id ? result.task_full_id + ' ' : '';
    await params.reply('✅ Задача ' + fullId + '«' + result.task_title + '» удалена.');
  } else {
    const reason = DELETE_ERROR_TEXT[result.error] ?? 'попробуйте позже.';
    await params.reply('⚠️ Не удалось удалить задачу: ' + reason);
  }
  return true;
}
