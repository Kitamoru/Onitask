import { describe, expect, it } from 'vitest';
import { attentionEscalationTarget } from '@/lib/attention';

describe('attentionEscalationTarget: API получает UUID, а не full_id', () => {
  it('возвращает task_id для запроса и full_id для тоста', () => {
    expect(
      attentionEscalationTarget({
        task_id: '406247fa-2aeb-4be9-83c5-4229908945c0',
        full_id: 'ONIT-121',
      })
    ).toEqual({
      taskId: '406247fa-2aeb-4be9-83c5-4229908945c0',
      displayId: 'ONIT-121',
    });
  });

  it('без task_id действие недоступно', () => {
    expect(attentionEscalationTarget({ task_id: null, full_id: 'ONIT-121' })).toBeNull();
  });

  it('если full_id пуст — displayId падает на task_id', () => {
    expect(
      attentionEscalationTarget({ task_id: 'uuid-1', full_id: null })
    ).toEqual({ taskId: 'uuid-1', displayId: 'uuid-1' });
  });
});
