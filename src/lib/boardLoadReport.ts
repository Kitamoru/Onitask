/**
 * Отчёт о результате загрузки доски.
 *
 * ЗАЧЕМ. ФАКТ (21.12.2026, логи Production): сервер доску отдаёт нормально
 * (`[my-data] bundle ... tasks=223 ... took=78-107ms`, ошибок 4xx/5xx нет),
 * но в большинстве документов клиент рисует доску ИЗ СНИМКА
 * (paintSource=snapshot), отчёт `board-fresh` не приходит, а снимок не
 * перезаписывается: возраст снимка на экране растёт (3,2 с -> 12,1 с).
 * Значит, свежий ответ my-data до экрана не доходит, и причина в клиенте:
 * между ответом сети и его применением что-то рвётся. Где именно - пока не
 * установлено, поэтому нужен точный след: applied / dropped / error /
 * no-initdata.
 *
 * ЗДЕСЬ РЕШЕНИЕ ЧИСТОЕ: отчёт собирается функцией, её можно проверить
 * тестом (AGENTS.md §5), а не «поиском текста в исходнике».
 */

/** Что произошло с ответом загрузки доски. */
export type BoardLoadOutcome =
  /** initData не пришёл - запрос не делали. */
  | 'no-initdata'
  /** Ответ получен, но применять его нельзя (не та доска / устаревший вызов). */
  | 'dropped'
  /** Ответ применён к стору. */
  | 'applied'
  /** Загрузка упала. */
  | 'error';

export interface BoardLoadReportInput {
  outcome: BoardLoadOutcome;
  /** Доска, которую запрашивали. */
  workspaceId?: string | null;
  /** Доска, которая сейчас активна на экране. */
  activeWorkspaceId?: string | null;
  /** Узкая загрузка (partial). */
  partial?: boolean;
  /** Сколько задач пришло в ответе. */
  taskCount?: number | null;
  /** На экране в этот момент был снимок, а не данные сети. */
  snapshotOnScreen?: boolean;
  /** Снимок удалось перезаписать свежими данными. */
  snapshotWritten?: boolean | null;
  /** Текст ошибки (для outcome=error). */
  error?: string | null;
}

/** Собрать полезную нагрузку отчёта. */
export function buildBoardLoadReport(
  input: BoardLoadReportInput,
): Record<string, unknown> {
  return {
    reason: 'board-load-end',
    outcome: input.outcome,
    workspaceId: input.workspaceId ?? null,
    activeWorkspaceId: input.activeWorkspaceId ?? null,
    partial: Boolean(input.partial),
    taskCount: input.taskCount ?? null,
    snapshotOnScreen: Boolean(input.snapshotOnScreen),
    snapshotWritten: input.snapshotWritten ?? null,
    error: input.error ?? null,
  };
}

/** Собрать отчёт о «замороженной» доске: на экране снимок, свежих данных нет. */
export interface BoardStaleReportInput {
  /** Возраст снимка на экране, мс. */
  snapshotAgeMs: number;
  /** Сколько попыток загрузки доски было в документе. */
  boardLoads: number;
  /** Сколько из них начались с initData на руках. */
  loadsWithInitData: number;
  /** Сколько карточек на экране. */
  tasks: number;
}

/**
 * Отчёт «замороженная доска».
 *
 * ФАКТ (21.12.2026, логи Production): сервер отдаёт доску быстро и полностью
 * (`tasks=223`, `took=78-107ms`), но в части документов клиент рисовал доску из
 * снимка и свежие данные не применял: `board-fresh` не приходил, снимок не
 * перезаписывался. Отчёт `board-stuck` про это молчит - он срабатывает, только
 * когда данных нет вовсе. Здесь - когда они есть, но старые.
 */
export function buildBoardStaleReport(
  input: BoardStaleReportInput,
): Record<string, unknown> {
  return {
    reason: 'board-stale',
    snapshotAgeMs: Math.max(0, input.snapshotAgeMs),
    boardLoads: input.boardLoads,
    loadsWithInitData: input.loadsWithInitData,
    tasks: input.tasks,
  };
}