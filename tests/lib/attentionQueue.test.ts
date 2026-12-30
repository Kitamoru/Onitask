import { describe, expect, it } from 'vitest';
import {
  buildAttentionQueue,
  buildSnoozedAttentionQueue,
  countAttentionItems,
  paginateAttentionQueue,
  type BuildAttentionQueueInput,
} from '@/lib/server/attentionQueue';

const NOW = new Date('2026-12-11T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function baseInput(overrides: Partial<BuildAttentionQueueInput> = {}): BuildAttentionQueueInput {
  return {
    now: NOW,
    reviewRows: [],
    escalationRows: [],
    orphanRows: [],
    failedRunRows: [],
    overloadRows: [],
    workerRows: [],
    stateRows: [],
    taskTitles: {},
    ...overrides,
  };
}

describe('buildAttentionQueue', () => {
  it('собирает пункты из всех источников с правильным видом и носителем', () => {
    const items = buildAttentionQueue(baseInput({
      reviewRows: [{ id: 't-1', title: 'Ревью', workspace_id: 'ws-1', reviewer_id: 'w-1', moved_to_column_at: hoursAgo(2) }],
      escalationRows: [{ id: 't-2', title: 'Эскалация', workspace_id: 'ws-1', escalation_reason: 'max_attempts', moved_to_column_at: hoursAgo(3) }],
      orphanRows: [{ id: 't-3', title: 'Блокер снят', workspace_id: 'ws-1', assigned_to: 'w-agent', moved_to_column_at: hoursAgo(4) }],
      failedRunRows: [{ id: 'run-1', task_id: 't-4', workspace_id: 'ws-1', error_code: 'bad_response', error_text: 'Пустой ответ', finished_at: hoursAgo(5) }],
      overloadRows: [{ id: 'w-2', display_name: 'Вадим', workspace_id: 'ws-1', total_load: 8, threshold: 6 }],
      workerRows: [{ id: 'w-agent', workspace_id: 'ws-1', type: 'agent', display_name: 'Minimax' }],
      taskTitles: { 't-4': 'Задача агента' },
    }));

    const byKind = Object.fromEntries(items.map((item) => [item.kind, item]));
    expect(items).toHaveLength(5);
    expect(byKind.review.task_id).toBe('t-1');
    expect(byKind.review.waiting_for).toBe('human');
    expect(byKind.decision.meta).toBe('max_attempts');
    expect(byKind.unblocked.waiting_for).toBe('agent');
    expect(byKind.failed.title).toBe('Задача агента');
    expect(byKind.failed.meta).toBe('Пустой ответ');
    expect(byKind.failed.task_id).toBe('t-4');
    expect(byKind.overload.task_id).toBeNull();
    expect(byKind.overload.meta).toBe('8 / 6');
  });

  it('ставит перегрузку наверх, остальное — по возрасту', () => {
    const items = buildAttentionQueue(baseInput({
      reviewRows: [{ id: 't-1', title: 'Свежее', workspace_id: 'ws-1', reviewer_id: 'w-1', moved_to_column_at: hoursAgo(1) }],
      escalationRows: [{ id: 't-2', title: 'Старое', workspace_id: 'ws-1', escalation_reason: null, moved_to_column_at: hoursAgo(10) }],
      overloadRows: [{ id: 'w-2', display_name: 'Вадим', workspace_id: 'ws-1', total_load: 9, threshold: 6 }],
    }));

    expect(items.map((item) => item.kind)).toEqual(['overload', 'decision', 'review']);
  });

  it('не возвращает обработанный пункт — иначе он всплывает при каждой загрузке', () => {
    const items = buildAttentionQueue(baseInput({
      orphanRows: [{ id: 't-3', title: 'Блокер снят', workspace_id: 'ws-1', assigned_to: null, moved_to_column_at: hoursAgo(4) }],
      stateRows: [{ workspace_id: 'ws-1', item_kind: 'unblocked', item_ref: 't-3', processed_at: hoursAgo(1), snoozed_until: null }],
    }));

    expect(items).toHaveLength(0);
  });

  it('прячет отложенный пункт до срока и возвращает после', () => {
    const rows = {
      orphanRows: [{ id: 't-3', title: 'Блокер снят', workspace_id: 'ws-1', assigned_to: null, moved_to_column_at: hoursAgo(4) }],
    };
    const snoozed = buildAttentionQueue(baseInput({
      ...rows,
      stateRows: [{ workspace_id: 'ws-1', item_kind: 'unblocked', item_ref: 't-3', processed_at: null, snoozed_until: hoursAgo(-2) }],
    }));
    const expired = buildAttentionQueue(baseInput({
      ...rows,
      stateRows: [{ workspace_id: 'ws-1', item_kind: 'unblocked', item_ref: 't-3', processed_at: null, snoozed_until: hoursAgo(1) }],
    }));

    expect(snoozed).toHaveLength(0);
    expect(expired).toHaveLength(1);
  });
});

/**
 * ONIT-92: пункт «Ждёт агента» появляется только после порога в 15 минут —
 * до него задача просто ждёт, пока pull-агент её заберёт.
 */
describe('buildAttentionQueue · waiting_agent (ONIT-92)', () => {
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

  it('не показывает задачу, ждущую меньше 15 минут', () => {
    const items = buildAttentionQueue(baseInput({
      waitingAgentRows: [
        { task_id: 't-1', workspace_id: 'ws-1', title: 'Свежая', agent_name: 'Minimax', waiting_since: minutesAgo(14), connector_paused: false },
      ],
    }));
    expect(items).toHaveLength(0);
  });

  it('показывает задачу после порога: вид, носитель, действие и текст причины', () => {
    const items = buildAttentionQueue(baseInput({
      waitingAgentRows: [
        { task_id: 't-1', workspace_id: 'ws-1', title: 'Ждёт', agent_name: 'Minimax', waiting_since: minutesAgo(16), connector_paused: false },
      ],
    }));

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'waiting_agent:t-1',
      kind: 'waiting_agent',
      ref_id: 't-1',
      task_id: 't-1',
      waiting_for: 'agent',
      actions: ['notify'],
    });
    expect(items[0].meta).toBe('Minimax · нет активного коннектора');
  });

  it('у коннектора на паузе другой текст причины', () => {
    const items = buildAttentionQueue(baseInput({
      waitingAgentRows: [
        { task_id: 't-1', workspace_id: 'ws-1', title: 'Ждёт', agent_name: null, waiting_since: minutesAgo(30), connector_paused: true },
      ],
    }));
    expect(items[0].meta).toBe('Агент · коннектор на паузе');
  });

  it('отметка «обработано» прячет пункт так же, как остальные виды', () => {
    const items = buildAttentionQueue(baseInput({
      waitingAgentRows: [
        { task_id: 't-1', workspace_id: 'ws-1', title: 'Ждёт', agent_name: 'Minimax', waiting_since: minutesAgo(60), connector_paused: false },
      ],
      stateRows: [{ workspace_id: 'ws-1', item_kind: 'waiting_agent', item_ref: 't-1', processed_at: hoursAgo(0.1), snoozed_until: null }],
    }));
    expect(items).toHaveLength(0);
  });
});

describe('buildAttentionQueue · failed-пункты без спама', () => {
  const failedRuns = [
    { id: 'run-1', task_id: 't-1', workspace_id: 'ws-1', error_code: 'timeout', error_text: 'таймаут 1', finished_at: hoursAgo(3) },
    { id: 'run-2', task_id: 't-1', workspace_id: 'ws-1', error_code: 'timeout', error_text: 'таймаут 2', finished_at: hoursAgo(2) },
    { id: 'run-3', task_id: 't-1', workspace_id: 'ws-1', error_code: 'timeout', error_text: 'таймаут 3', finished_at: hoursAgo(1) },
  ];

  it('несколько упавших прогонов одной задачи → один пункт с последней ошибкой и числом попыток', () => {
    const items = buildAttentionQueue(baseInput({
      failedRunRows: failedRuns,
      taskTitles: { 't-1': 'Задача' },
    }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'failed:run-3',
      kind: 'failed',
      task_id: 't-1',
      meta: 'таймаут 3 · попыток: 3',
    });
  });

  it('эскалация по задаче скрывает failed-пункты той же задачи — одна карточка на задачу', () => {
    const items = buildAttentionQueue(baseInput({
      failedRunRows: failedRuns,
      escalationRows: [
        { id: 't-1', title: 'Задача', workspace_id: 'ws-1', escalation_reason: 'max_attempts', moved_to_column_at: hoursAgo(1) },
      ],
      taskTitles: { 't-1': 'Задача' },
    }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'decision:t-1', kind: 'decision' });
  });

  it('checkpoint-эскалация тоже скрывает failed-пункты', () => {
    const items = buildAttentionQueue(baseInput({
      failedRunRows: failedRuns,
      escalationRows: [
        { id: 't-1', title: 'Задача', workspace_id: 'ws-1', escalation_reason: 'checkpoint', moved_to_column_at: hoursAgo(1) },
      ],
    }));
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('checkpoint');
  });

  it('эскалация другой задачи не скрывает failed-пункт', () => {
    const items = buildAttentionQueue(baseInput({
      failedRunRows: [failedRuns[0]],
      escalationRows: [
        { id: 't-2', title: 'Другая', workspace_id: 'ws-1', escalation_reason: 'max_attempts', moved_to_column_at: hoursAgo(1) },
      ],
    }));
    expect(items.map((item) => item.kind).sort()).toEqual(['decision', 'failed']);
  });

  it('обработанный последний прогон скрывает всю группу failed', () => {
    const items = buildAttentionQueue(baseInput({
      failedRunRows: failedRuns,
      stateRows: [{ workspace_id: 'ws-1', item_kind: 'failed', item_ref: 'run-3', processed_at: hoursAgo(0.1), snoozed_until: null }],
    }));
    expect(items).toHaveLength(0);
  });
});

/**
 * Демо-набор прототипа `docs/design/onitask-widget-dark-v11.html` (`demo()` + `sortedItems()`):
 * перегрузка всегда наверху, дальше самое давнее. Возраста в демо разные, поэтому
 * порядок однозначен и не зависит от нашего tie-break по id.
 *
 * `question` (ALP-49) в наборе есть, но источника у него пока нет (ONIT-108) —
 * он не попадает в очередь, и это зафиксировано ниже явно.
 */
describe('демо-набор прототипа v11', () => {
  const items = buildAttentionQueue(baseInput({
    failedRunRows: [
      { id: 'run-41', task_id: 'ALP-41', workspace_id: 'ws-1', error_code: 'max_attempts', error_text: null, finished_at: hoursAgo(51) },
    ],
    reviewRows: [
      { id: 'ALP-48', title: 'Миграция workspace_settings: колонка и индекс', workspace_id: 'ws-1', reviewer_id: 'w-marina', moved_to_column_at: hoursAgo(26) },
      { id: 'ALP-52', title: 'Ключ NeuralDeep Hub в переменных окружения', workspace_id: 'ws-1', reviewer_id: 'w-cline', moved_to_column_at: hoursAgo(3) },
    ],
    escalationRows: [
      { id: 'ALP-53', title: 'Права записи для workspace_links', workspace_id: 'ws-1', escalation_reason: 'conflicting_requirements', moved_to_column_at: hoursAgo(5) },
    ],
    orphanRows: [
      { id: 'ALP-57', title: 'Миграция workspace_links: перенос данных', workspace_id: 'ws-1', assigned_to: 'w-cursor', moved_to_column_at: hoursAgo(1) },
    ],
    overloadRows: [
      { id: 'БУЛАТ', display_name: 'Булат', workspace_id: 'ws-1', total_load: 3, threshold: 3 },
    ],
    workerRows: [{ id: 'w-cursor', workspace_id: 'ws-1', type: 'agent', display_name: 'Cursor' }],
    taskTitles: { 'ALP-41': 'Миграция profiles: добавить last_active_workspace_id' },
  }));

  it('порядок совпадает с прототипом: перегрузка, затем по возрасту', () => {
    expect(items.map((item) => item.id)).toEqual([
      'overload:БУЛАТ',
      'failed:run-41',
      'review:ALP-48',
      'decision:ALP-53',
      'review:ALP-52',
      'unblocked:ALP-57',
    ]);
  });

  it('счётчики по демо-набору: 6 пунктов, question без источника', () => {
    const counters = countAttentionItems(items);
    expect(counters.all).toBe(6);
    expect(counters.byKind).toMatchObject({
      failed: 1,
      review: 2,
      decision: 1,
      unblocked: 1,
      overload: 1,
      question: 0,
      waiting_agent: 0,
    });
    expect(counters.agents).toBe(1);
    expect(counters.humans).toBe(5);
  });
});

describe('countAttentionItems / paginateAttentionQueue', () => {
  const items = buildAttentionQueue(baseInput({
    reviewRows: [
      { id: 't-1', title: 'Ревью 1', workspace_id: 'ws-1', reviewer_id: 'w-1', moved_to_column_at: hoursAgo(1) },
      { id: 't-2', title: 'Ревью 2', workspace_id: 'ws-1', reviewer_id: 'w-1', moved_to_column_at: hoursAgo(2) },
    ],
    orphanRows: [{ id: 't-3', title: 'Блокер снят', workspace_id: 'ws-1', assigned_to: 'w-agent', moved_to_column_at: hoursAgo(3) }],
    workerRows: [{ id: 'w-agent', workspace_id: 'ws-1', type: 'agent', display_name: 'Minimax' }],
  }));

  it('считает группы и виды по всему набору', () => {
    const counters = countAttentionItems(items);
    expect(counters.all).toBe(3);
    expect(counters.agents).toBe(1);
    expect(counters.humans).toBe(2);
    expect(counters.byKind.review).toBe(2);
    expect(counters.byKind.unblocked).toBe(1);
    expect(counters.byKind.overload).toBe(0);
  });

  it('отдаёт страницу с курсором и общим числом', () => {
    const first = paginateAttentionQueue(items, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.total).toBe(3);
    expect(first.next_cursor).toBe('2');

    const second = paginateAttentionQueue(items, { limit: 2, cursor: first.next_cursor });
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
    expect(second.items[0].id).not.toBe(first.items[0].id);
  });

  it('фильтр «агенты» отсекает человеческие пункты и считает счётчики по фильтру', () => {
    const page = paginateAttentionQueue(items, { filter: 'agents' });
    expect(page.items.map((item) => item.kind)).toEqual(['unblocked']);
    expect(page.total).toBe(1);
    expect(page.counters.humans).toBe(0);
    expect(page.counters.agents).toBe(1);
  });

  it('не падает на мусорном курсоре и не отдаёт больше 100 строк', () => {
    expect(paginateAttentionQueue(items, { cursor: 'abc' }).items).toHaveLength(3);
    expect(paginateAttentionQueue(items, { limit: 5000 }).items).toHaveLength(3);
  });
});

/**
 * Отложенные пункты (прототип v11): «Отложить до завтра» прячет пункт из
 * очереди, но не теряет его — он живёт во вкладке «Отложенные».
 */
describe('отложенные пункты', () => {
  const snoozedRows = {
    orphanRows: [
      { id: 't-3', title: 'Блокер снят', workspace_id: 'ws-1', assigned_to: null, moved_to_column_at: hoursAgo(4) },
    ],
    stateRows: [
      { workspace_id: 'ws-1', item_kind: 'unblocked', item_ref: 't-3', processed_at: null, snoozed_until: hoursAgo(-2) },
    ],
  };

  it('отложенный пункт не попадает в обычную очередь, но виден в своей вкладке', () => {
    expect(buildAttentionQueue(baseInput(snoozedRows))).toHaveLength(0);

    const snoozed = buildSnoozedAttentionQueue(baseInput(snoozedRows));
    expect(snoozed).toHaveLength(1);
    expect(snoozed[0].snoozed).toBe(true);
  });

  it('счётчик отложенных виден на вкладках, а «сейчас» его не считает', () => {
    const now = buildAttentionQueue(baseInput(snoozedRows));
    const later = buildSnoozedAttentionQueue(baseInput(snoozedRows));

    const counters = countAttentionItems([...now, ...later]);
    expect(counters.all).toBe(0);
    expect(counters.snoozed).toBe(1);
  });

  it('фильтр «отложенные» отдаёт только отложенные пункты', () => {
    const page = paginateAttentionQueue(
      buildSnoozedAttentionQueue(baseInput(snoozedRows)),
      { filter: 'snoozed' },
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0].snoozed).toBe(true);
    expect(page.total).toBe(1);
  });
});

/** Номер задачи в доске собирается из префикса доски и task_number. */
describe('full_id', () => {
  it('«ALP-41» из префикса доски и номера', () => {
    const items = buildAttentionQueue(baseInput({
      reviewRows: [
        { id: 't-1', title: 'Ревью', workspace_id: 'ws-1', reviewer_id: 'w-1', task_number: 41, moved_to_column_at: hoursAgo(2) },
      ],
      taskPrefixByWorkspace: { 'ws-1': 'ALP' },
    }));

    expect(items[0].full_id).toBe('ALP-41');
  });

  it('без префикса номера нет — пусто, а не мусор', () => {
    const items = buildAttentionQueue(baseInput({
      reviewRows: [
        { id: 't-1', title: 'Ревью', workspace_id: 'ws-1', reviewer_id: 'w-1', task_number: 41, moved_to_column_at: hoursAgo(2) },
      ],
    }));

    expect(items[0].full_id).toBeNull();
  });
});

describe('ONIT-71: контрольная точка в очереди', () => {
  it('эскалация с escalation_reason=checkpoint получает вид checkpoint и своё действие', () => {
    const items = buildAttentionQueue(baseInput({
      escalationRows: [
        {
          id: 't-cp',
          title: 'Промежуточный результат',
          workspace_id: 'ws-1',
          escalation_reason: 'checkpoint',
          assigned_agent: 'Onitask',
          moved_to_column_at: hoursAgo(1),
        },
      ],
    }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'checkpoint:t-cp',
      kind: 'checkpoint',
      ref_id: 't-cp',
      task_id: 't-cp',
      agent_name: 'Onitask',
      meta: 'checkpoint',
      waiting_for: 'human',
      actions: ['checkpoint'],
    });
    const counters = countAttentionItems(items);
    expect(counters.byKind.checkpoint).toBe(1);
    expect(counters.byKind.decision).toBe(0);
  });
});

describe('ONIT-86: остановленные задачи в очереди', () => {
  it('строит пункт stopped: ref_id — execution, действия продолжить/снять/открыть', () => {
    const items = buildAttentionQueue(baseInput({
      stoppedRows: [
        {
          task_id: 't-1',
          workspace_id: 'ws-1',
          title: 'Остановленная задача',
          task_number: 41,
          moved_to_column_at: hoursAgo(3),
          stopped_at: hoursAgo(2),
          stopped_by_name: 'Вадим',
          stop_reason: 'передумал',
          execution_id: 'exec-1',
          agent_name: 'Onitask',
          resume_agent_name: 'Onitask',
          resume_available: true,
        },
      ],
      taskPrefixByWorkspace: { 'ws-1': 'ONIT' },
    }));

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'stopped:exec-1',
      kind: 'stopped',
      ref_id: 'exec-1',
      task_id: 't-1',
      title: 'Остановленная задача',
      full_id: 'ONIT-41',
      agent_name: 'Onitask',
      meta: 'Причина: передумал · Остановил: Вадим',
      waiting_for: 'human',
      actions: ['resume', 'release_task', 'open'],
      resume_available: true,
    });
    expect(items[0].age_hours).toBe(2);
  });

  it('сохраняет resume_available=false — кнопка «Продолжить» неактивна', () => {
    const items = buildAttentionQueue(baseInput({
      stoppedRows: [
        {
          task_id: 't-1',
          workspace_id: 'ws-1',
          title: 'Остановленная',
          moved_to_column_at: null,
          stopped_at: hoursAgo(1),
          execution_id: 'exec-1',
          resume_available: false,
        },
      ],
    }));
    expect(items[0].resume_available).toBe(false);
  });

  it('без execution_id ref_id — task_id (задача всё равно открывается)', () => {
    const items = buildAttentionQueue(baseInput({
      stoppedRows: [
        {
          task_id: 't-7',
          workspace_id: 'ws-1',
          title: 'Без прогона',
          moved_to_column_at: hoursAgo(1),
          stopped_at: null,
          execution_id: null,
          resume_available: true,
        },
      ],
    }));
    expect(items[0].id).toBe('stopped:t-7');
    expect(items[0].ref_id).toBe('t-7');
  });

  it('остановка скрывает failed-пункт той же задачи — одна карточка на задачу', () => {
    const items = buildAttentionQueue(baseInput({
      failedRunRows: [
        { id: 'run-1', task_id: 't-1', workspace_id: 'ws-1', error_code: 'timeout', error_text: 'таймаут', finished_at: hoursAgo(1) },
      ],
      stoppedRows: [
        {
          task_id: 't-1',
          workspace_id: 'ws-1',
          title: 'Задача',
          moved_to_column_at: hoursAgo(2),
          stopped_at: hoursAgo(1),
          execution_id: 'exec-1',
          resume_available: true,
        },
      ],
    }));
    expect(items.map((item) => item.kind)).toEqual(['stopped']);
  });
});
