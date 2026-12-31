import { describe, expect, it } from 'vitest';
import {
  attentionRecipientPlan,
  routeForAlert,
} from '../../supabase/functions/bot-notify/recipients';

describe('bot-notify routing (v1.4)', () => {
  it('«Требует внимания» и пара escalation_alert/escalation_resolved уходят в ЛС', () => {
    for (const type of ['escalation_alert', 'escalation_resolved', 'failed', 'stopped']) {
      expect(routeForAlert(type)).toBe('dm_attention');
      expect(attentionRecipientPlan(type)).toEqual({
        strategy: 'first',
        chain: ['creator', 'reviewer', 'admin'],
      });
    }
  });

  it('персональные уведомления — DM, прочие broadcast — группы', () => {
    expect(routeForAlert('task_review')).toBe('dm_personal');
    expect(routeForAlert('task_done')).toBe('dm_personal');
    expect(routeForAlert('agent_waits_pickup')).toBe('dm_personal');
    for (const type of ['cascade_unblock', 'handoff_chain', 'handoff_chain_alert', 'duplicate', 'enrichment_degraded']) {
      expect(routeForAlert(type)).toBe('group');
      expect(attentionRecipientPlan(type)).toBeNull();
    }
  });

  it('resolution_notify и неизвестные типы не маршрутизируются', () => {
    expect(routeForAlert('resolution_notify')).toBe('unknown');
    expect(routeForAlert('unknown_type')).toBe('unknown');
  });
});
