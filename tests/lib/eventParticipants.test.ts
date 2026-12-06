// Тесты разрешения участников события — чистый модуль, без сети и БД.
//
// Главное правило, которое они держат: модель может вернуть любое имя, но
// участником становится только тот, кто есть в списке досок пользователя.
// Ошибка здесь означала бы либо добавление чужого человека в календарь, либо
// молчаливую потерю участника.

import { describe, it, expect } from 'vitest';
import {
  resolveParticipants,
  buildRosterPromptBlock,
  type EventRoster,
} from '../../src/lib/bot/eventParticipants';

const bulat = {
  profileId: 'p-bulat',
  displayName: 'truebulat',
  telegramId: 555,
  connectionId: 'conn-bulat',
};

const elenaNoCalendar = {
  profileId: 'p-elena',
  displayName: 'elena_gordok',
  telegramId: 777,
  connectionId: null,
};

const roster: EventRoster = {
  people: [bulat, elenaNoCalendar],
  contexts: [{ workspaceName: 'ОниДизайн', context: '@truebulat = Булат' }],
};

describe('resolveParticipants', () => {
  it('коллега с календарём → invited', () => {
    const [outcome] = resolveParticipants(roster, ['truebulat']);
    expect(outcome).toEqual({ kind: 'invited', person: bulat, name: 'truebulat' });
  });

  it('коллега без календаря → тоже invited, а не «не найден»', () => {
    // Приглашение уходит всем, кого сервер опознал: календарь участник
    // подключит сам, а иначе он никогда не узнал бы, что его зовут.
    const [outcome] = resolveParticipants(roster, ['elena_gordok']);
    expect(outcome).toEqual({
      kind: 'invited',
      person: elenaNoCalendar,
      name: 'elena_gordok',
    });
  });

  it('человека нет в списке → not_found', () => {
    const [outcome] = resolveParticipants(roster, ['Иван']);
    expect(outcome).toEqual({ kind: 'not_found', name: 'Иван' });
  });

  it('регистр и @ не мешают совпадению', () => {
    const [outcome] = resolveParticipants(roster, ['@TrueBulat']);
    expect(outcome.kind).toBe('invited');
  });

  it('крайние пробелы не мешают совпадению', () => {
    const [outcome] = resolveParticipants(roster, ['  truebulat  ']);
    expect(outcome.kind).toBe('invited');
  });

  it('человек, названный дважды, попадает в результат один раз', () => {
    // Иначе в его календаре появились бы два одинаковых события.
    const outcomes = resolveParticipants(roster, ['truebulat', 'TrueBulat']);
    expect(outcomes).toHaveLength(1);
  });

  it('пустые имена пропускаются', () => {
    expect(resolveParticipants(roster, ['', '   '])).toEqual([]);
  });

  it('все исходы собираются в одном порядке', () => {
    const outcomes = resolveParticipants(roster, [
      'truebulat',
      'elena_gordok',
      'Иван',
    ]);
    expect(outcomes.map((o) => o.kind)).toEqual([
      'invited',
      'invited',
      'not_found',
    ]);
  });

  it('пустой список людей: любое имя — not_found', () => {
    const outcomes = resolveParticipants({ people: [], contexts: [] }, ['Булат']);
    expect(outcomes).toEqual([{ kind: 'not_found', name: 'Булат' }]);
  });
});

describe('buildRosterPromptBlock', () => {
  it('пустой список → пустой блок (промпт остаётся прежним)', () => {
    expect(buildRosterPromptBlock({ people: [], contexts: [] })).toBe('');
  });

  it('перечисляет людей и описания досок', () => {
    const block = buildRosterPromptBlock(roster);
    expect(block).toContain('- truebulat');
    expect(block).toContain('- elena_gordok');
    expect(block).toContain('[ОниДизайн] @truebulat = Булат');
  });

  it('пустое описание доски не попадает в блок', () => {
    const block = buildRosterPromptBlock({
      people: [],
      contexts: [{ workspaceName: 'Пустая', context: '   ' }],
    });
    expect(block).toBe('');
  });

  it('длинное описание обрезается', () => {
    const block = buildRosterPromptBlock({
      people: [],
      contexts: [{ workspaceName: 'Доска', context: 'я'.repeat(2000) }],
    });
    expect(block).toContain('…');
    expect(block.length).toBeLessThan(1000);
  });
});
