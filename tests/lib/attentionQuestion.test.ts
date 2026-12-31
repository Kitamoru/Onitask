import { describe, expect, it } from 'vitest';
import { buildAttentionQueue } from '@/lib/server/attentionQueue';
import { attentionItemActions, attentionRowText } from '@/lib/attention';

describe('attention queue · question (insufficient_context)', () => {
  it('insufficient_context даёт отдельный вид question, а не decision', () => {
    const items = buildAttentionQueue({
      now: new Date('2026-12-31T12:00:00Z'),
      reviewRows: [],
      escalationRows: [
        {
          id: 't-1',
          title: 'Уточнить период',
          workspace_id: 'ws-1',
          escalation_reason: 'insufficient_context',
          assigned_agent: 'Minimax',
          moved_to_column_at: '2026-12-31T11:00:00Z',
        },
        {
          id: 't-2',
          title: 'Эскалация',
          workspace_id: 'ws-1',
          escalation_reason: 'max_attempts',
          moved_to_column_at: '2026-12-31T11:00:00Z',
        },
        {
          id: 't-3',
          title: 'Точка',
          workspace_id: 'ws-1',
          escalation_reason: 'checkpoint',
          moved_to_column_at: '2026-12-31T11:00:00Z',
        },
      ],
      orphanRows: [],
      failedRunRows: [],
      overloadRows: [],
      workerRows: [],
      stateRows: [],
      taskTitles: {},
    });
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId['question:t-1']).toMatchObject({
      kind: 'question',
      ref_id: 't-1',
      task_id: 't-1',
      meta: 'insufficient_context',
      actions: ['answer'],
    });
    expect(byId['decision:t-2']).toMatchObject({ kind: 'decision' });
    expect(byId['checkpoint:t-3']).toMatchObject({ kind: 'checkpoint' });
  });

  it('question получает действие answer и понятный текст строки', () => {
    const item = {
      id: 'question:t-1',
      kind: 'question' as const,
      ref_id: 't-1',
      task_id: 't-1',
      workspace_id: 'ws-1',
      title: 'Вопрос',
      meta: 'insufficient_context',
      agent_name: 'Minimax',
      waiting_for: 'human' as const,
      age_hours: 1,
      actions: ['answer'],
    };
    expect(attentionItemActions(item)).toEqual(['open', 'answer']);
    const text = attentionRowText(item);
    expect(text.l1).toContain('Агент «Minimax» задаёт вопрос');
    expect(text.l2).toBe('Ответьте агенту, чтобы он продолжил');
    expect(text.hint).toContain('Причина:');
  });
});
