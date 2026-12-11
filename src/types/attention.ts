/**
 * Клиентские типы очереди «Требует внимания» (ONIT-82 / ONIT-89).
 * Зеркалят контракт src/lib/server/attentionQueue.ts — считает всё сервер,
 * клиент только показывает.
 */

export type AttentionKind =
  | 'question'
  | 'decision'
  | 'failed'
  | 'unblocked'
  | 'review'
  | 'overload'
  | 'waiting_agent';

export type AttentionWaitingFor = 'agent' | 'human';

export type AttentionFilter = 'all' | 'agents' | 'humans';

export interface AttentionItem {
  /** Стабильный ключ пункта: `${kind}:${ref_id}` */
  id: string;
  kind: AttentionKind;
  ref_id: string;
  task_id: string | null;
  workspace_id: string;
  title: string;
  meta: string | null;
  waiting_for: AttentionWaitingFor;
  age_hours: number | null;
  actions: string[];
}

export interface AttentionCounters {
  all: number;
  agents: number;
  humans: number;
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
  | 'handoff'
  | 'return_to_work'
  | 'reassign';
