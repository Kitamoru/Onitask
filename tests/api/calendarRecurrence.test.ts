// 191: серверная логика повторений (варианты none/daily/weekly/biweekly).
import { describe, it, expect } from 'vitest';
import {
  disableEventRecurrence,
  generateOccurrencesForMaster,
  setEventRecurrenceOption,
  topUpProfileRecurrences,
  type RecurrenceEventRow,
} from '@core/server/calendarRecurrence';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const HORIZON = new Date(NOW.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();

type Op = {
  type: string;
  table: string;
  payload?: unknown;
  filters: Array<{ col: string; val?: unknown }>;
};

function makeFake(opts: {
  existing?: Array<{ start_at: string }>;
  masters?: RecurrenceEventRow[];
  updatedRow?: RecurrenceEventRow | null;
  row?: RecurrenceEventRow | null;
} = {}) {
  const operations: Op[] = [];
  const from = (table: string) => {
    const state: {
      type: string;
      payload?: Record<string, unknown>;
      filters: Array<{ col: string; val?: unknown }>;
    } = { type: '', filters: [] };

    const mergedUpdateRow = () => ({
      ...(opts.updatedRow ?? opts.row ?? opts.masters?.[0] ?? MASTER),
      ...(state.type === 'update' && state.payload ? state.payload : {}),
    });

    const finish = () => {
      operations.push({ type: state.type, table, payload: state.payload, filters: state.filters });
      if (state.type === 'select') {
        const isOccurrences = state.filters.some((f) => f.col === 'recurrence_master_id');
        const isMasters = state.filters.some((f) => f.col === 'profile_id');
        if (isOccurrences) return { data: opts.existing ?? [], error: null };
        if (isMasters) return { data: opts.masters ?? [], error: null };
        return { data: [], error: null };
      }
      if (state.type === 'update') return { data: mergedUpdateRow(), error: null };
      return { data: null, error: null };
    };

    const chain: Record<string, unknown> = {};
    chain.select = () => {
      if (!state.type) state.type = 'select';
      return chain;
    };
    chain.update = (payload: Record<string, unknown>) => {
      state.type = 'update';
      state.payload = payload;
      return chain;
    };
    chain.insert = (payload: unknown) => {
      state.type = 'insert';
      state.payload = payload as Record<string, unknown> | undefined;
      return chain;
    };
    chain.delete = () => {
      state.type = 'delete';
      return chain;
    };
    chain.eq = (col: string, val: unknown) => {
      state.filters.push({ col, val });
      return chain;
    };
    chain.neq = (col: string, val: unknown) => {
      state.filters.push({ col: `neq:${col}`, val });
      return chain;
    };
    chain.gt = (col: string, val: unknown) => {
      state.filters.push({ col: `gt:${col}`, val });
      return chain;
    };
    chain.not = (...args: unknown[]) => {
      state.filters.push({ col: 'not', val: args });
      return chain;
    };
    chain.order = () => chain;
    chain.limit = () => chain;
    chain.single = async () => {
      operations.push({ type: state.type, table, payload: state.payload, filters: state.filters });
      return { data: mergedUpdateRow(), error: null };
    };
    chain.maybeSingle = async () => ({ data: opts.row ?? opts.masters?.[0] ?? null, error: null });
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(finish()).then(resolve, reject);
    return chain;
  };
  return { client: { from }, operations };
}

const MASTER: RecurrenceEventRow = {
  id: 'master-1',
  profile_id: 'profile-1',
  provider: 'yandex',
  remote_event_id: 'uid-master',
  connection_id: 'conn-1',
  title: 'Планёрка',
  description: 'Обсуждение',
  start_at: NOW.toISOString(),
  end_at: '2026-12-26T13:00:00.000Z',
  is_all_day: false,
  reminder_minutes_before: 15,
  telemost_link: null,
  participants: null,
  source_event_id: null,
  recurrence_rule: null,
  recurrence_until: null,
  recurrence_master_id: null,
};

function insertedRows(ops: Op[]): Array<Record<string, unknown>> {
  const inserts = ops.filter((o) => o.type === 'insert');
  expect(inserts.length).toBeGreaterThan(0);
  return inserts.flatMap((o) => o.payload as Array<Record<string, unknown>>);
}

describe('setEventRecurrenceOption', () => {
  it('включает «каждый день»: правило FREQ=DAILY и 365 вхождений', async () => {
    const fake = makeFake();
    const res = await setEventRecurrenceOption(fake.client as never, MASTER, 'daily', NOW);
    expect(res.option).toBe('daily');
    expect(res.master_id).toBe('master-1');

    const updateOp = fake.operations.find((o) => o.type === 'update');
    expect(updateOp?.payload).toMatchObject({ recurrence_rule: 'FREQ=DAILY', recurrence_until: HORIZON });

    const rows = insertedRows(fake.operations);
    expect(rows).toHaveLength(365);
    expect(rows[0]).toMatchObject({
      recurrence_master_id: 'master-1',
      title: 'Планёрка',
      reminder_minutes_before: 15,
    });
    expect(String(rows[0].remote_event_id)).toMatch(/^rec:master-1:/);
    const starts = rows.map((r) => Date.parse(String(r.start_at)));
    expect(starts[1] - starts[0]).toBe(24 * 60 * 60 * 1000);
  });

  it('включает «раз в неделю» (52) и «раз в две недели» (26)', async () => {
    const weeklyFake = makeFake();
    await setEventRecurrenceOption(weeklyFake.client as never, MASTER, 'weekly', NOW);
    expect(insertedRows(weeklyFake.operations)).toHaveLength(52);
    const weeklyUpdate = weeklyFake.operations.find((o) => o.type === 'update');
    expect(weeklyUpdate?.payload).toMatchObject({ recurrence_rule: 'FREQ=WEEKLY' });

    const biFake = makeFake();
    await setEventRecurrenceOption(biFake.client as never, MASTER, 'biweekly', NOW);
    const biRows = insertedRows(biFake.operations);
    expect(biRows).toHaveLength(26);
    const biUpdate = biFake.operations.find((o) => o.type === 'update');
    expect(biUpdate?.payload).toMatchObject({ recurrence_rule: 'FREQ=WEEKLY;INTERVAL=2' });
    const biStarts = biRows.map((r) => Date.parse(String(r.start_at)));
    expect(biStarts[1] - biStarts[0]).toBe(14 * 24 * 60 * 60 * 1000);
  });

  it('смена частоты у вхождения: удаляет старые будущие вхождения и перестраивает серию', async () => {
    const occurrence = {
      ...MASTER,
      id: 'occ-1',
      recurrence_master_id: 'master-1',
      start_at: '2027-02-06T12:00:00.000Z',
    };
    const fake = makeFake({
      row: { ...MASTER, recurrence_rule: 'FREQ=WEEKLY' },
    });
    const res = await setEventRecurrenceOption(fake.client as never, occurrence, 'daily', NOW);
    expect(res.option).toBe('daily');
    expect(res.master_id).toBe('master-1');

    const del = fake.operations.find((o) => o.type === 'delete');
    expect(del?.filters).toEqual([
      { col: 'recurrence_master_id', val: 'master-1' },
      { col: `gt:start_at`, val: NOW.toISOString() },
    ]);
    const update = fake.operations.find((o) => o.type === 'update');
    expect(update?.payload).toMatchObject({ recurrence_rule: 'FREQ=DAILY' });
    expect(insertedRows(fake.operations)).toHaveLength(365);
  });

  it('тот же вариант на вхождении — только догенерация, без удаления/смены правила', async () => {
    const occurrence = {
      ...MASTER,
      id: 'occ-1',
      recurrence_master_id: 'master-1',
    };
    const fake = makeFake({
      row: { ...MASTER, recurrence_rule: 'FREQ=WEEKLY', recurrence_until: HORIZON },
    });
    await setEventRecurrenceOption(fake.client as never, occurrence, 'weekly', NOW);
    expect(fake.operations.some((o) => o.type === 'delete')).toBe(false);
    expect(fake.operations.some((o) => o.type === 'update')).toBe(false);
    expect(insertedRows(fake.operations)).toHaveLength(52);
  });

  it('none на мастере: удаляет вхождения и снимает правило', async () => {
    const fake = makeFake();
    const res = await setEventRecurrenceOption(
      fake.client as never,
      { ...MASTER, recurrence_rule: 'FREQ=WEEKLY' },
      'none',
      NOW,
    );
    expect(res.option).toBe('none');
    expect(res.kept_event_id).toBe('master-1');
    const del = fake.operations.find((o) => o.type === 'delete');
    expect(del?.filters).toEqual([{ col: 'recurrence_master_id', val: 'master-1' }]);
    const update = fake.operations.find((o) => o.type === 'update');
    expect(update?.payload).toEqual({ recurrence_rule: null, recurrence_until: null });
  });
});

describe('disableEventRecurrence / generate', () => {
  it('идемпотентность: уже существующие вхождения не вставляются повторно', async () => {
    const firstStart = '2027-01-02T12:00:00.000Z';
    const fake = makeFake({ existing: [{ start_at: firstStart }] });
    const res = await generateOccurrencesForMaster(
      fake.client as never,
      { ...MASTER, recurrence_rule: 'FREQ=WEEKLY' },
      NOW,
    );
    const rows = insertedRows(fake.operations);
    expect(rows).toHaveLength(51);
    expect(rows.some((r) => r.start_at === firstStart)).toBe(false);
    expect(res.inserted).toBe(51);
  });

  it('выключение на вхождении: удаляет остальные вхождения, оставляет выбранное', async () => {
    const occurrence = {
      ...MASTER,
      id: 'occ-1',
      recurrence_master_id: 'master-1',
      start_at: '2027-02-06T12:00:00.000Z',
    };
    const fake = makeFake();
    const res = await disableEventRecurrence(fake.client as never, occurrence);
    expect(res).toEqual({ kept_event_id: 'occ-1', master_id: 'master-1' });

    const del = fake.operations.find((o) => o.type === 'delete');
    expect(del?.filters).toEqual([
      { col: 'recurrence_master_id', val: 'master-1' },
      { col: 'neq:id', val: 'occ-1' },
    ]);
    const updates = fake.operations.filter((o) => o.type === 'update');
    expect(updates[0].payload).toEqual({ recurrence_master_id: null });
    expect(updates[0].filters).toEqual([{ col: 'id', val: 'occ-1' }]);
    expect(updates[1].payload).toEqual({ recurrence_rule: null, recurrence_until: null });
    expect(updates[1].filters).toEqual([{ col: 'id', val: 'master-1' }]);
  });
});

describe('topUpProfileRecurrences', () => {
  it('догенерирует только серии с истёкшим/близким горизонтом', async () => {
    const oldMaster: RecurrenceEventRow = {
      ...MASTER,
      id: 'master-old',
      recurrence_rule: 'FREQ=WEEKLY',
      recurrence_until: new Date(NOW.getTime() + 10 * 86400000).toISOString(),
    };
    const freshMaster: RecurrenceEventRow = {
      ...MASTER,
      id: 'master-fresh',
      recurrence_rule: 'FREQ=WEEKLY',
      recurrence_until: new Date(NOW.getTime() + 400 * 86400000).toISOString(),
    };
    const fake = makeFake({ masters: [oldMaster, freshMaster] });
    await topUpProfileRecurrences(fake.client as never, 'profile-1', NOW);
    const inserts = fake.operations.filter((o) => o.type === 'insert');
    expect(inserts).toHaveLength(1);
    const rows = inserts[0].payload as Array<{ recurrence_master_id: string }>;
    expect(rows.every((r) => r.recurrence_master_id === 'master-old')).toBe(true);
  });
});
