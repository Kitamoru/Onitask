const REASON_LABELS: Record<string, string> = {
  insufficient_context: 'Не хватает информации, чтобы продолжить',
  conflicting_requirements: 'В требованиях есть противоречие',
  blocked_by: 'Задача зависит от другой задачи',
  out_of_scope: 'Задача выходит за рамки возможностей агента',
  max_attempts: 'Не удалось выполнить задачу после трёх попыток',
  unsupported_task: 'Агент не может выполнить эту задачу',
  checkpoint: 'Промежуточный результат — ждёт подтверждения',
};

export function escalationReasonLabel(reason: string | null | undefined): string {
  if (!reason) return 'Причина не указана';
  return REASON_LABELS[reason] ?? reason.replaceAll('_', ' ');
}

export function escalationSummary(reason: string | null | undefined): string {
  return escalationReasonLabel(reason);
}
