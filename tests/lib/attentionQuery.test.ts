import { describe, it, expect } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  attentionCountersQueryKey,
  invalidateAttentionQueries,
  isAttentionQueryKey,
} from '@/lib/api/attentionQuery';

describe('ONIT-71 sync: инвалидатор кэша «Требует внимания»', () => {
  it('узнаёт ключи очереди и счётчиков во всех scope/filter', () => {
    expect(isAttentionQueryKey(['attention-queue', 'workspace', 'ws-1', 'all'])).toBe(true);
    expect(isAttentionQueryKey(['attention-counters', 'all', 'all'])).toBe(true);
    expect(isAttentionQueryKey(attentionCountersQueryKey('workspace', 'ws-1'))).toBe(true);
    expect(isAttentionQueryKey(['board-counts'])).toBe(false);
    expect(isAttentionQueryKey(['task-attachments', 't-1'])).toBe(false);
    expect(isAttentionQueryKey([])).toBe(false);
  });

  it('помечает протухшими только очередь и счётчики, не трогая другие кэши', () => {
    const qc = new QueryClient();
    const queueKey = ['attention-queue', 'workspace', 'ws-1', 'all'] as const;
    const countersKey = ['attention-counters', 'workspace', 'ws-1'] as const;
    const boardKey = ['board-counts'] as const;
    qc.setQueryData(queueKey, { items: [] });
    qc.setQueryData(countersKey, { counters: { all: 0 } });
    qc.setQueryData(boardKey, { boards: [] });

    invalidateAttentionQueries(qc);

    expect(qc.getQueryState(queueKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(countersKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(boardKey)?.isInvalidated).not.toBe(true);
  });
});
