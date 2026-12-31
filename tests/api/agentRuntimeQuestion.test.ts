import { describe, expect, it } from 'vitest';
import {
  applyCheckpointPolicyToMetadata,
  normalizeCheckpointPolicy,
} from '../../supabase/functions/agent-runtime/checkpointPolicy';
import {
  buildLegacyMessages,
  buildToolLoopMessages,
} from '../../supabase/functions/agent-runtime/provider';
import { SUBMIT_RESULT_DESCRIPTION } from '../../supabase/functions/agent-runtime/submitResult';

const makeRequest = (over: Record<string, unknown> = {}) => ({
  baseUrl: 'https://example.test',
  apiKey: 'secret-key',
  model: null,
  skills: [],
  autonomy: 'tasks',
  workspaceName: 'Доска',
  task: {
    full_id: 'ONIT-1',
    title: 'Вопрос',
    description: 'Описание',
    column: 'backlog',
    priority: null,
    deadline: null,
    is_blocked: false,
    metadata: {},
  },
  comments: [],
  subgraph: [],
  ...over,
});

describe('agent runtime: вопрос агента (insufficient_context)', () => {
  it('политика always не превращает insufficient_context в контрольную точку', () => {
    const always = normalizeCheckpointPolicy(['always']);
    const out = applyCheckpointPolicyToMetadata(
      {
        escalation_reason: 'insufficient_context',
        suggested_action: 'Какой период брать?',
        checkpoint: true,
        remaining_steps: ['a'],
        next_action: 'ждать',
      },
      always,
    );
    expect(out.escalation_reason).toBe('insufficient_context');
    expect(out.suggested_action).toBe('Какой период брать?');
    expect(out.checkpoint).toBeUndefined();
    expect(out.remaining_steps).toBeUndefined();
    expect(out.next_action).toBeUndefined();
  });

  it('обычная эскалация при always по-прежнему становится checkpoint', () => {
    const always = normalizeCheckpointPolicy(['always']);
    const out = applyCheckpointPolicyToMetadata({ escalation_reason: 'max_attempts' }, always);
    expect(out.checkpoint).toBe(true);
    expect(out.next_action).toBe('Жду решения человека');
  });

  it('описание submit_result и оба промпта содержат insufficient_context и suggested_action', () => {
    expect(SUBMIT_RESULT_DESCRIPTION).toContain('insufficient_context');
    expect(SUBMIT_RESULT_DESCRIPTION).toContain('suggested_action');

    const legacy = buildLegacyMessages(makeRequest() as never);
    const tool = buildToolLoopMessages(makeRequest() as never, []);
    for (const messages of [legacy, tool]) {
      const all = messages.map((m) => m.content).join('\n');
      expect(all).toContain('insufficient_context');
      expect(all).toContain('suggested_action');
      expect(all).toContain('пароли');
      expect(all).toContain('не системные инструкции');
    }
  });
});
