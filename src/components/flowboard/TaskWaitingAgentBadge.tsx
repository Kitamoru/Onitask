export interface TaskWaitingAgentBadgeProps {
  className?: string;
}

/**
 * ONIT-92: задача назначена на агента, который её ещё не забрал.
 *
 * Признак приходит из вьюхи waiting_agent_tasks (pending-строка в outbox +
 * нет открытого исполнения + нет активного коннектора), поэтому бейдж
 * исчезает сам, как только агент взял задачу. Янтарный — «ждём», не «ошибка»:
 * красный занят блокировкой.
 */
export function TaskWaitingAgentBadge({ className = '' }: TaskWaitingAgentBadgeProps) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded px-1 py-0.5 font-display text-body-sm font-medium whitespace-nowrap ${className}`.trim()}
      style={{
        color: 'var(--color-accent-amber)',
        backgroundColor: 'transparent',
        border: '1px solid var(--color-accent-amber)',
        borderRadius: 'var(--radius-flowboard-section)',
      }}
      aria-label="Состояние: Ждёт агента"
    >
      Ждёт агента
    </span>
  );
}
