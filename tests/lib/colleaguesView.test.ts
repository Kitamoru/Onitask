// Тесты проекции ростера для экрана «Мои коллеги».
//
// Два свойства, которые нельзя терять: экран показывает ровно то, что видит
// бот (имя + доски + факт календаря), и не выносит наружу идентификаторы
// (telegram_id, id подключения, id профиля). Проверяется вызовом реальной
// функции, а не поиском подстроки в исходнике.

import { describe, it, expect } from 'vitest';
import { toColleaguesView } from '../../src/lib/colleaguesView';
import type { EventRoster } from '../../src/lib/bot/eventParticipants';

const roster: EventRoster = {
  people: [
    {
      profileId: 'p-bulat',
      displayName: 'truebulat',
      telegramId: 555,
      connectionId: 'conn-bulat',
      workspaceNames: ['ОниДизайн', 'Маркетинг'],
    },
    {
      profileId: 'p-elena',
      displayName: 'elena_gordok',
      telegramId: 777,
      connectionId: null,
      workspaceNames: ['ОниДизайн'],
    },
  ],
  contexts: [{ workspaceName: 'ОниДизайн', context: '@truebulat = Булат' }],
  boards: [
    { name: 'Маркетинг', hasContext: false },
    { name: 'ОниДизайн', hasContext: true },
  ],
};

describe('toColleaguesView', () => {
  it('отдаёт имя, доски и факт подключённого календаря', () => {
    const view = toColleaguesView(roster);

    expect(view.people).toEqual([
      {
        displayName: 'truebulat',
        boards: ['ОниДизайн', 'Маркетинг'],
        calendarConnected: true,
      },
      {
        displayName: 'elena_gordok',
        boards: ['ОниДизайн'],
        calendarConnected: false,
      },
    ]);
  });

  it('не выносит наружу telegram_id, id подключения и id профиля', () => {
    const serialized = JSON.stringify(toColleaguesView(roster));

    expect(serialized).not.toContain('555');
    expect(serialized).not.toContain('777');
    expect(serialized).not.toContain('conn-bulat');
    expect(serialized).not.toContain('p-bulat');
    expect(serialized).not.toContain('p-elena');
  });

  it('показывает только доски без описания', () => {
    expect(toColleaguesView(roster).boardsWithoutContext).toEqual(['Маркетинг']);
  });

  it('не падает на ростере без досок и без имён досок', () => {
    const bare: EventRoster = {
      people: [
        {
          profileId: 'p-ivan',
          displayName: 'ivan',
          telegramId: null,
          connectionId: null,
        },
      ],
      contexts: [],
    };

    expect(toColleaguesView(bare)).toEqual({
      people: [{ displayName: 'ivan', boards: [], calendarConnected: false }],
      boardsWithoutContext: [],
    });
  });
});
