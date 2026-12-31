// supabase/functions/bot-notify/recipients.ts — чистые правила маршрутизации
// алертов и цепочек получателей (тестируются в vitest).

export type AlertRoute = 'dm_personal' | 'dm_attention' | 'group' | 'unknown';

export const DM_PERSONAL_ALERTS = [
  'task_done',
  'task_started',
  'task_review',
  'task_comment',
  'deadline_approaching',
  'agent_waits_pickup',
  'task_assignment',
  'member_added',
] as const;

export const DM_ATTENTION_ALERTS = [
  'escalation_alert',
  'escalation_resolved',
  'failed',
  'stopped',
] as const;

export const GROUP_BROADCAST_ALERTS = [
  'cascade_unblock',
  'handoff_chain',
  'handoff_chain_alert',
  'duplicate',
  'enrichment_degraded',
] as const;

export function routeForAlert(alertType: string): AlertRoute {
  if ((DM_PERSONAL_ALERTS as readonly string[]).includes(alertType)) return 'dm_personal';
  if ((DM_ATTENTION_ALERTS as readonly string[]).includes(alertType)) return 'dm_attention';
  if ((GROUP_BROADCAST_ALERTS as readonly string[]).includes(alertType)) return 'group';
  return 'unknown';
}

export type RecipientRole = 'creator' | 'reviewer' | 'admin';

export interface AttentionRecipientPlan {
  strategy: 'first';
  chain: RecipientRole[];
}

/** «Требует внимания» в ЛС: первый доступный по цепочке creator → reviewer → owner/admin. */
export function attentionRecipientPlan(alertType: string): AttentionRecipientPlan | null {
  if (!(DM_ATTENTION_ALERTS as readonly string[]).includes(alertType)) return null;
  return { strategy: 'first', chain: ['creator', 'reviewer', 'admin'] };
}
