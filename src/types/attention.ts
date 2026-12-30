/**
 * Клиентские типы очереди «Требует внимания» (ONIT-82 / ONIT-89).
 * Зеркалят контракт src/lib/server/attentionQueue.ts — считает всё сервер,
 * клиент только показывает.
 */

export type AttentionKind =
  | 'question'
  | 'decision'
  | 'checkpoint'
  | 'failed'
  | 'unblocked'
  | 'review'
  | 'overload'
  | 'waiting_agent'
  | 'stopped';

export type AttentionWaitingFor = 'agent' | 'human';

/** 'snoozed' — отложенные пункты (прототип v11: вкладка «Отложенные»). */
export type AttentionFilter = 'all' | 'agents' | 'humans' | 'snoozed';

export interface AttentionItem {
  /** Стабильный ключ пункта: `${kind}:${ref_id}` */
  id: string;
  kind: AttentionKind;
  ref_id: string;
  task_id: string | null;
  workspace_id: string;
  title: string;
  meta: string | null;
  /** Агент, которому принадлежит сигнал (эскалация, падение, снятый блокер). */
  agent_name?: string | null;
  /** Человек-исполнитель (ревью, снятый блокер). */
  assignee_name?: string | null;
  /** Пункт отложен до утра (прототип v11). */
  snoozed?: boolean;
  /** Номер задачи в доске («ALP-41») — как в прототипе. */
  full_id?: string | null;
  waiting_for: AttentionWaitingFor;
  age_hours: number | null;
  actions: string[];
  /** Остановленная задача: есть ли доступный агент для «Продолжить». */
  resume_available?: boolean;
}

export interface AttentionCounters {
  all: number;
  agents: number;
  humans: number;
  /** Отложенные пункты — для вкладки «Отложенные». */
  snoozed: number;
  byKind: Record<AttentionKind, number>;
}

export interface AttentionPage {
  items: AttentionItem[];
  counters: AttentionCounters;
  total: number;
  next_cursor: string | null;
}

/** Действие, которое клиент умеет выполнить над пунктом. */
export type AttentionUiAction =
  | 'open'
  | 'retry'
  | 'answer'
  /** ONIT-71: открыть карточку контрольной точки. */
  | 'checkpoint'
  | 'handoff'
  | 'return_to_work'
  | 'reassign'
  /** Ревью-решение по сдаче (approve / fix). */
  | 'review'
  /** Отложить пункт до завтра. */
  | 'snooze'
  /** Вернуть отложенный пункт в очередь. */
  | 'unsnooze'
  /** Снять задачу с агента, который не справился (исполнитель пустой). */
  | 'release_task'
  /** ONIT-86: продолжить остановленную задачу на доступном агенте. */
  | 'resume';
