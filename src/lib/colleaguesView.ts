// src/lib/colleaguesView.ts — проекция ростера бота для экрана «Мои коллеги».
//
// ЧИСТЫЙ модуль: ни Supabase, ни сети. Экран показывает ровно то, что видит
// бот при /event, поэтому источник — тот же loadEventRoster, а не отдельный
// запрос: иначе список на экране разошёлся бы с тем, кого бот реально зовёт.
//
// Приватность: telegramId, connectionId и profileId наружу не отдаются —
// клиенту достаточно имени, досок и факта «календарь подключён».

import type { EventRoster } from './bot/eventParticipants';

export interface ColleagueView {
  /** workers.display_name — то, по чему бот узнаёт человека. */
  displayName: string;
  /** Имена досок, в которых состоит человек. */
  boards: string[];
  calendarConnected: boolean;
}

export interface ColleaguesView {
  people: ColleagueView[];
  /** Доски без описания «кто есть кто» — по ним бот не поймёт «Булат» → `truebulat`. */
  boardsWithoutContext: string[];
}

export function toColleaguesView(roster: EventRoster): ColleaguesView {
  return {
    people: roster.people.map((person) => ({
      displayName: person.displayName,
      boards: person.workspaceNames ?? [],
      calendarConnected: person.connectionId !== null,
    })),
    boardsWithoutContext: (roster.boards ?? [])
      .filter((board) => !board.hasContext)
      .map((board) => board.name),
  };
}
