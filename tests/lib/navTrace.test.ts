// След клиентских переходов.
//
// Тест ВЫПОЛНЯЕТ код (AGENTS.md §5): пишет переходы в подменённое окно и
// читает их обратно. Нужен для диагностики «документ загрузился несколько раз
// за одно открытие»: по следу видно, был ли наш переход перед уходом документа.
import { describe, expect, it } from 'vitest';
import {
  NAV_TRACE_KEY,
  NAV_TRACE_MAX,
  NAV_TRACE_URL_MAX,
  readNavTrace,
  traceNav,
} from '@/lib/navTrace';

describe('след клиентских переходов', () => {
  it('пишет переход и читается обратно', () => {
    const win: Record<string, unknown> = {};

    traceNav('replace', '/flowboard?open_task_id=1', win);

    const entries = readNavTrace(win);
    expect(entries.length).toBe(1);
    expect(entries[0].method).toBe('replace');
    expect(entries[0].url).toBe('/flowboard?open_task_id=1');
    expect(typeof entries[0].at).toBe('number');
  });

  it('отрезает фрагмент Telegram и ограничивает длину адреса', () => {
    const win: Record<string, unknown> = {};
    const long = '/' + 'a'.repeat(NAV_TRACE_URL_MAX + 50);

    traceNav('push', long + '#tgWebAppData=secret', win);

    const last = readNavTrace(win)[0];
    expect(last.url).not.toContain('#');
    expect(last.url).not.toContain('tgWebAppData');
    expect(last.url.length).toBe(NAV_TRACE_URL_MAX);
  });

  it('держит только последние переходы', () => {
    const win: Record<string, unknown> = {};

    for (let i = 0; i < NAV_TRACE_MAX + 4; i += 1) traceNav('push', '/page-' + i, win);

    const entries = readNavTrace(win);
    expect(entries.length).toBe(NAV_TRACE_MAX);
    expect(entries[entries.length - 1].url).toBe('/page-' + (NAV_TRACE_MAX + 3));
  });

  it('окно без следа читается как пустой список', () => {
    expect(readNavTrace({})).toEqual([]);
    expect(readNavTrace(null)).toEqual([]);
    expect(readNavTrace({ [NAV_TRACE_KEY]: 'не массив' })).toEqual([]);
  });

  it('без окна запись не бросает', () => {
    expect(() => traceNav('push', '/x', null)).not.toThrow();
    expect(readNavTrace(null)).toEqual([]);
  });
});
