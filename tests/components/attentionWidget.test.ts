/**
 * Виджет «Требует внимания»: при счётчике 0 пустого состояния быть не должно.
 *
 * Проверяем настоящий рендер (react-dom/server) с подменённым useQuery:
 * утверждение идёт по выданной разметке, а не по тексту исходника. Если
 * пустое состояние вернуть — тест упадёт.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const queryState = {
  data: { counters: { all: 0, agents: 0, humans: 0, snoozed: 0, byKind: {} } },
  isPending: false,
};

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => queryState,
}));

import { AttentionWidget } from '@/components/attention/AttentionWidget';

describe('AttentionWidget', () => {
  it('при счётчике 0 показывает ноль и не показывает пустое состояние', () => {
    const markup = renderToStaticMarkup(
      React.createElement(AttentionWidget, { scope: 'all', onOpen: () => {} })
    );

    expect(markup).toContain('Требует внимания');
    expect(markup).toMatch(/>0</);
    expect(markup).not.toContain('Ничего не ждёт вашего решения');
    expect(markup).not.toContain('Ничего не ждет вашего решения');
  });
});
